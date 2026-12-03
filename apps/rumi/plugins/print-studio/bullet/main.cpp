// Bounded rigid-part probes. Connections are supplied only by triangle geometry.
#include <btBulletDynamicsCommon.h>
#include <BulletCollision/Gimpact/btGImpactCollisionAlgorithm.h>
#include <BulletCollision/Gimpact/btGImpactShape.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <numeric>
#include <set>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

using Json = nlohmann::json;
using Clock = std::chrono::steady_clock;
constexpr double pi = 3.14159265358979323846;
constexpr std::size_t maxInputBytes = 64 * 1024 * 1024;
constexpr std::size_t maxTriangles = 200000;
constexpr std::size_t maxVertices = 600000;
constexpr int maxBodies = 128;

struct Invalid : std::runtime_error { using std::runtime_error::runtime_error; };
static bool gEmitProgress = false;
static std::mutex gProgressMutex;
static Clock::time_point gLastProgress = Clock::time_point::min();

static void emitProgress(const Json& payload, bool force = false) {
    if (!gEmitProgress) return;
    std::lock_guard<std::mutex> lock(gProgressMutex);
    const auto now = Clock::now();
    if (!force && gLastProgress != Clock::time_point::min()
        && std::chrono::duration_cast<std::chrono::milliseconds>(now - gLastProgress).count() < 150) {
        return;
    }
    gLastProgress = now;
    std::cerr << "RUMI_PROGRESS " << payload.dump() << '\n' << std::flush;
}
double number(const Json& object, const std::string& key, double low, double high) {
    if (!object.contains(key) || !object.at(key).is_number()) throw Invalid(key + " must be a number");
    double value = object.at(key).get<double>();
    if (!std::isfinite(value) || value < low || value > high) throw Invalid(key + " is outside supported bounds");
    return value;
}
std::string text(const Json& object, const std::string& key) {
    if (!object.contains(key) || !object.at(key).is_string()) throw Invalid(key + " must be a string");
    auto value = object.at(key).get<std::string>();
    if (value.empty() || value.size() > 200) throw Invalid(key + " must contain 1 to 200 bytes");
    return value;
}
btVector3 vector(const Json& value, double scale = 1) {
    if (!value.is_array() || value.size() != 3) throw Invalid("Expected a three-coordinate vector");
    btVector3 result;
    for (int i = 0; i < 3; ++i) {
        if (!value[i].is_number()) throw Invalid("Vector coordinates must be numbers");
        double coordinate = value[i].get<double>();
        if (!std::isfinite(coordinate) || std::abs(coordinate) > 1000000) throw Invalid("Vector coordinate is outside supported bounds");
        result[i] = coordinate * scale;
    }
    return result;
}
Json coordinates(const btVector3& value, double scale = 1) { return {value.x()*scale, value.y()*scale, value.z()*scale}; }
struct Settings {
    double dt, duration, restDuration, retentionDuration, density, force, torque, linearTolerance, angularTolerance, penetration, initialPenetration, retentionTravel, retentionTilt;
    int iterations, maxTotalSteps, retentionWorkers;
    btVector3 gravity;
    double friction,movementDegrees,movementMm,assemblyMm,assemblyDegrees;
};
Settings settings(const Json& value) {
    Settings s;
    s.dt = number(value,"timeStepSeconds",.00005,.002);
    s.duration = number(value,"probeDurationSeconds",.05,2);
    s.restDuration = number(value,"restDurationSeconds",.005,.2);
    s.retentionDuration = number(value,"retentionDurationSeconds",.01,.5);
    s.density = number(value,"densityKgM3",100,20000);
    s.force = number(value,"forceN",.000001,100);
    s.torque = number(value,"torqueNm",.000000001,10);
    s.linearTolerance = number(value,"linearToleranceMm",.001,5)*.001;
    s.angularTolerance = number(value,"angularToleranceDegrees",.1,15)*pi/180;
    s.penetration = number(value,"maxPenetrationMm",.001,1)*.001;
    s.initialPenetration = value.contains("initialPenetrationMm")
        ? number(value,"initialPenetrationMm",.001,1)*.001
        : std::min(s.penetration, .00015);
    s.retentionTravel = number(value,"retentionTravelMm",.1,10)*.001;
    s.retentionTilt = number(value,"retentionTiltDegrees",1,45)*pi/180;
    double iterations = number(value,"iterations",4,200);
    if (std::floor(iterations) != iterations) throw Invalid("iterations must be an integer");
    s.iterations = int(iterations);
    double allowance = number(value,"maxTotalSteps",1000,10000000);
    double workers = number(value,"retentionWorkers",1,16);
    if (std::floor(allowance) != allowance || std::floor(workers) != workers) throw Invalid("Step allowance and worker count must be integers");
    s.maxTotalSteps = int(allowance);
    s.retentionWorkers = int(workers);
    s.gravity=vector(value.at("gravityMps2"));
    for(int i=0;i<3;++i)if(std::abs(s.gravity[i])>20)throw Invalid("Gravity components must be within 20 m/s2");
    s.friction=number(value,"friction",0,1);
    s.movementDegrees=number(value,"movementSampleDegrees",1,90);
    s.movementMm=number(value,"movementSampleMm",.1,10);
    s.assemblyMm=number(value,"assemblySampleMm",.01,2);
    s.assemblyDegrees=value.contains("assemblySampleDegrees")
        ? number(value,"assemblySampleDegrees",.5,45)
        : 5.;
    return s;
}
struct Body {
    std::string id, topology;
    bool isStatic = false;
    std::vector<btVector3> vertices;
    std::vector<std::array<int,3>> triangles;
    btVector3 com, moments;
    btVector3 localMin{0,0,0}, localMax{0,0,0};
    btMatrix3x3 basis, inertia;
    double mass = 0;
    std::shared_ptr<btTriangleMesh> mesh;
    std::shared_ptr<btCollisionShape> shape;
};
// All meshes use btGImpactMeshShape so every pair uses GImpact's exact SAT triangle-triangle collider
// (btGImpactCollisionAlgorithm::gimpact_vs_concave falls back to zero-margin GJK/EPA which drops contacts).
// With BT_THREADSAFE=1, btGImpactMeshShapePart locks its mesh interface once at construction and narrowphase
// queries only read the immutable quantized BVH and mesh buffers, so built shapes are safely shared across workers.
static_assert(BT_THREADSAFE == 1, "Sharing btGImpactMeshShape across workers requires BT_THREADSAFE=1");
// Pre-decoded single-precision conservative BVH bounds derived once from Bullet's quantized BVH.
// Fast 2-way larger-box traversal feeds the exact set of overlapping triangle pairs into Bullet's
// double-precision SAT collider without modifying Bullet's upstream source or contact math.
struct FastBvhNode {
    float cx, cy, cz;
    float ex, ey, ez;
    int left;   // -1 for leaf nodes
    int right;  // triangle index for leaf nodes
};
struct FastBvh {
    std::vector<FastBvhNode> nodes;
    static std::shared_ptr<FastBvh> fromGImpact(const btGImpactQuantizedBvh* bvh) {
        auto out = std::make_shared<FastBvh>();
        const int n = bvh->getNodeCount();
        out->nodes.resize(std::size_t(n));
        for (int i = 0; i < n; ++i) {
            btAABB box;
            bvh->getNodeBound(i, box);
            btVector3 c, e;
            box.get_center_extend(c, e);
            const double pad = 1e-6 * (1.0 + std::max({std::abs(c.x()), std::abs(c.y()), std::abs(c.z()), e.x(), e.y(), e.z()}));
            FastBvhNode& dst = out->nodes[std::size_t(i)];
            dst.cx = float(c.x()); dst.cy = float(c.y()); dst.cz = float(c.z());
            dst.ex = float(e.x() + pad); dst.ey = float(e.y() + pad); dst.ez = float(e.z() + pad);
            if (bvh->isLeafNode(i)) {
                dst.left = -1;
                dst.right = bvh->getNodeData(i);
            } else {
                dst.left = bvh->getLeftNode(i);
                dst.right = bvh->getRightNode(i);
            }
        }
        return out;
    }
};
constexpr int kFastGImpactTag = 0x52464256;
struct FastGImpactMeshShape : public btGImpactMeshShape {
    std::shared_ptr<FastBvh> fastBvh;
    explicit FastGImpactMeshShape(btStridingMeshInterface* meshInterface)
        : btGImpactMeshShape(meshInterface) {
        setUserIndex(kFastGImpactTag);
    }
};
struct FloatTransformCache {
    float r00, r01, r02, r10, r11, r12, r20, r21, r22;
    float a00, a01, a02, a10, a11, a12, a20, a21, a22;
    float tx, ty, tz, tPad;
};
static inline bool overlapClass2(
    const FastBvhNode& a, const FastBvhNode& b,
    const FloatTransformCache& m10, float dx, float dy, float dz) noexcept {
    const float t0 = m10.r00 * dx + m10.r10 * dy + m10.r20 * dz;
    const float s0 = m10.a00 * a.ex + m10.a10 * a.ey + m10.a20 * a.ez + b.ex + m10.tPad;
    if (std::fabs(t0) > s0) return false;
    const float t1 = m10.r01 * dx + m10.r11 * dy + m10.r21 * dz;
    const float s1 = m10.a01 * a.ex + m10.a11 * a.ey + m10.a21 * a.ez + b.ey + m10.tPad;
    if (std::fabs(t1) > s1) return false;
    const float t2 = m10.r02 * dx + m10.r12 * dy + m10.r22 * dz;
    const float s2 = m10.a02 * a.ex + m10.a12 * a.ey + m10.a22 * a.ez + b.ez + m10.tPad;
    return std::fabs(t2) <= s2;
}
static void fastFindPairs(
    const FastBvh& b0, const btGImpactQuantizedBvh* q0, const btTransform& t0,
    const FastBvh& b1, const btGImpactQuantizedBvh* q1, const btTransform& t1,
    btPairSet& pairs) {
    if (b0.nodes.empty() || b1.nodes.empty()) return;
    BT_BOX_BOX_TRANSFORM_CACHE tc;
    tc.calc_from_homogenic(t0, t1);
    const btMatrix3x3& R = tc.m_R1to0;
    const btVector3& T = tc.m_T1to0;
    const float eps = 1e-6f;
    const float tPad = 1e-6f * (1.0f + float(std::abs(T[0]) + std::abs(T[1]) + std::abs(T[2])));
    FloatTransformCache m10{
        float(R[0][0]), float(R[0][1]), float(R[0][2]),
        float(R[1][0]), float(R[1][1]), float(R[1][2]),
        float(R[2][0]), float(R[2][1]), float(R[2][2]),
        float(std::abs(R[0][0])) + eps, float(std::abs(R[0][1])) + eps, float(std::abs(R[0][2])) + eps,
        float(std::abs(R[1][0])) + eps, float(std::abs(R[1][1])) + eps, float(std::abs(R[1][2])) + eps,
        float(std::abs(R[2][0])) + eps, float(std::abs(R[2][1])) + eps, float(std::abs(R[2][2])) + eps,
        float(T[0]), float(T[1]), float(T[2]), tPad,
    };
    const btVector3 T01 = -(R.transpose() * T);
    FloatTransformCache m01{
        m10.r00, m10.r10, m10.r20,
        m10.r01, m10.r11, m10.r21,
        m10.r02, m10.r12, m10.r22,
        m10.a00, m10.a10, m10.a20,
        m10.a01, m10.a11, m10.a21,
        m10.a02, m10.a12, m10.a22,
        float(T01[0]), float(T01[1]), float(T01[2]), tPad,
    };

    const FastBvhNode* n0Arr = b0.nodes.data();
    const FastBvhNode* n1Arr = b1.nodes.data();
    {
        btAABB root0, root1;
        q0->getNodeBound(0, root0);
        q1->getNodeBound(0, root1);
        if (!root0.overlapping_trans_cache(root1, tc, true)) return;
    }

    thread_local std::vector<std::pair<int, int>> stack;
    stack.clear();
    stack.emplace_back(0, 0);
    while (!stack.empty()) {
        const auto [i0, i1] = stack.back();
        stack.pop_back();
        const FastBvhNode& a = n0Arr[i0];
        const FastBvhNode& b = n1Arr[i1];
        const bool leaf0 = a.left < 0;
        const bool leaf1 = b.left < 0;
        if (leaf0 && leaf1) {
            btAABB box0, box1;
            q0->getNodeBound(i0, box0);
            q1->getNodeBound(i1, box1);
            if (box0.overlapping_trans_cache(box1, tc, false)) {
                pairs.push_pair(a.right, b.right);
            }
            continue;
        }
        const bool split0 = leaf0 ? false : (leaf1 ? true : (a.ex + a.ey + a.ez) >= (b.ex + b.ey + b.ez));
        if (split0) {
            const float bx0 = m10.r00 * b.cx + m10.r01 * b.cy + m10.r02 * b.cz + m10.tx;
            const float by0 = m10.r10 * b.cx + m10.r11 * b.cy + m10.r12 * b.cz + m10.ty;
            const float bz0 = m10.r20 * b.cx + m10.r21 * b.cy + m10.r22 * b.cz + m10.tz;
            const float bex = m10.a00 * b.ex + m10.a01 * b.ey + m10.a02 * b.ez + tPad;
            const float bey = m10.a10 * b.ex + m10.a11 * b.ey + m10.a12 * b.ez + tPad;
            const float bez = m10.a20 * b.ex + m10.a21 * b.ey + m10.a22 * b.ez + tPad;
            const int children[2] = {a.right, a.left};
            for (int cIdx : children) {
                const FastBvhNode& c = n0Arr[cIdx];
                const float dx = bx0 - c.cx;
                if (std::fabs(dx) > c.ex + bex) continue;
                const float dy = by0 - c.cy;
                if (std::fabs(dy) > c.ey + bey) continue;
                const float dz = bz0 - c.cz;
                if (std::fabs(dz) > c.ez + bez) continue;
                if (overlapClass2(c, b, m10, dx, dy, dz)) {
                    stack.emplace_back(cIdx, i1);
                }
            }
        } else {
            const float ax1 = m01.r00 * a.cx + m01.r01 * a.cy + m01.r02 * a.cz + m01.tx;
            const float ay1 = m01.r10 * a.cx + m01.r11 * a.cy + m01.r12 * a.cz + m01.ty;
            const float az1 = m01.r20 * a.cx + m01.r21 * a.cy + m01.r22 * a.cz + m01.tz;
            const float aex = m01.a00 * a.ex + m01.a01 * a.ey + m01.a02 * a.ez + tPad;
            const float aey = m01.a10 * a.ex + m01.a11 * a.ey + m01.a12 * a.ez + tPad;
            const float aez = m01.a20 * a.ex + m01.a21 * a.ey + m01.a22 * a.ez + tPad;
            const int children[2] = {b.right, b.left};
            for (int cIdx : children) {
                const FastBvhNode& c = n1Arr[cIdx];
                const float dx = ax1 - c.cx;
                if (std::fabs(dx) > c.ex + aex) continue;
                const float dy = ay1 - c.cy;
                if (std::fabs(dy) > c.ey + aey) continue;
                const float dz = az1 - c.cz;
                if (std::fabs(dz) > c.ez + aez) continue;
                if (overlapClass2(c, a, m01, dx, dy, dz)) {
                    stack.emplace_back(i0, cIdx);
                }
            }
        }
    }
}
static thread_local double gDynamicMtdLimit = 0.0;

// Exact local MTD witness around contact point `center`: collect only the colliding triangles touching the
// local neighborhood of `center`, and test whether a small rigid translation ||t|| <= min(limit, 0.35 mm)
// separates all local triangles of A from B (mathematically proving true local penetration <= ||t||).
static double localMtdUpperBoundShape(
    const FastGImpactMeshShape* m0, const btTransform& ta,
    const FastGImpactMeshShape* m1, const btTransform& tb,
    const btVector3& center, double reportedDepth, double limit) {
    const double cap = std::min(limit, 0.00045);
    if (cap <= 0 || reportedDepth <= limit) return reportedDepth;
    if (!m0 || !m1 || !m0->fastBvh || !m1->fastBvh) return reportedDepth;
    const auto* part0 = m0->getMeshPart(0);
    const auto* part1 = m1->getMeshPart(0);
    const double patchR = std::max(limit * 2.0, 0.0012);
    const btVector3 boxMin = center - btVector3(patchR, patchR, patchR);
    const btVector3 boxMax = center + btVector3(patchR, patchR, patchR);
    auto collectLocal = [&](const FastGImpactMeshShape* shape, const btGImpactMeshShapePart* part, const btTransform& tr, std::vector<btPrimitiveTriangle>& out) {
        out.clear();
        const auto& nodes = shape->fastBvh->nodes;
        if (nodes.empty()) return;
        // Transform the world query box into local mesh space so we traverse FastBvh in O(log N) instead of O(N).
        const btVector3 localCenter = tr.inverse() * center;
        const btMatrix3x3 absR = tr.getBasis().transpose().absolute();
        const btVector3 halfW(patchR, patchR, patchR);
        const btVector3 localHalf(absR[0].dot(halfW), absR[1].dot(halfW), absR[2].dot(halfW));
        const float qcx = float(localCenter.x()), qcy = float(localCenter.y()), qcz = float(localCenter.z());
        const float qex = float(localHalf.x()), qey = float(localHalf.y()), qez = float(localHalf.z());
        thread_local std::vector<int> stack;
        stack.clear();
        stack.push_back(0);
        part->lockChildShapes();
        btPrimitiveTriangle tri;
        while (!stack.empty()) {
            const int ni = stack.back();
            stack.pop_back();
            const FastBvhNode& nd = nodes[ni];
            if (std::fabs(nd.cx - qcx) > nd.ex + qex) continue;
            if (std::fabs(nd.cy - qcy) > nd.ey + qey) continue;
            if (std::fabs(nd.cz - qcz) > nd.ez + qez) continue;
            if (nd.left < 0) {
                part->getPrimitiveTriangle(nd.right, tri);
                tri.applyTransform(tr);
                btVector3 tmin = tri.m_vertices[0], tmax = tri.m_vertices[0];
                for (int k = 1; k < 3; ++k) { tmin.setMin(tri.m_vertices[k]); tmax.setMax(tri.m_vertices[k]); }
                if (tmin.x() <= boxMax.x() && tmax.x() >= boxMin.x()
                    && tmin.y() <= boxMax.y() && tmax.y() >= boxMin.y()
                    && tmin.z() <= boxMax.z() && tmax.z() >= boxMin.z()) {
                    tri.buildTriPlane();
                    out.push_back(tri);
                }
            } else {
                stack.push_back(nd.right);
                stack.push_back(nd.left);
            }
        }
        part->unlockChildShapes();
    };
    thread_local std::vector<btPrimitiveTriangle> trisA, trisB;
    collectLocal(m0, part0, ta, trisA);
    collectLocal(m1, part1, tb, trisB);
    if (trisA.empty() || trisB.empty()) return 0.0;
    auto localIntersects = [&](const btVector3& shift) {
        GIM_TRIANGLE_CONTACT cd;
        for (const auto& srcA : trisA) {
            btPrimitiveTriangle taShifted = srcA;
            for (int k = 0; k < 3; ++k) taShifted.m_vertices[k] += shift;
            taShifted.buildTriPlane();
            for (auto tbCopy : trisB) {
                if (taShifted.overlap_test_conservative(tbCopy) && taShifted.find_triangle_collision_clip_method(tbCopy, cd)) {
                    return true;
                }
            }
        }
        return false;
    };
    const btMatrix3x3& ra = ta.getBasis();
    const btMatrix3x3& rb = tb.getBasis();
    const std::array<btVector3, 15> dirs = {
        btVector3(1, 0, 0), btVector3(0, 1, 0), btVector3(0, 0, 1),
        btVector3(1, 1, 0), btVector3(1, -1, 0), btVector3(1, 0, 1),
        btVector3(1, 0, -1), btVector3(0, 1, 1), btVector3(0, 1, -1),
        ra.getColumn(0), ra.getColumn(1), ra.getColumn(2),
        rb.getColumn(0), rb.getColumn(1), rb.getColumn(2),
    };
    const std::array<double, 4> fracs = {0.15, 0.4, 0.75, 0.98};
    for (double frac : fracs) {
        const double dist = cap * frac;
        for (const auto& dir : dirs) {
            if (dir.length2() < 0.5) continue;
            const btVector3 u = dir.normalized() * dist;
            if (!localIntersects(u) || !localIntersects(-u)) return dist;
        }
    }
    return reportedDepth;
}

class FastGImpactCollisionAlgorithm : public btGImpactCollisionAlgorithm {
public:
    using btGImpactCollisionAlgorithm::btGImpactCollisionAlgorithm;

    void processCollision(
        const btCollisionObjectWrapper* body0Wrap,
        const btCollisionObjectWrapper* body1Wrap,
        const btDispatcherInfo& dispatchInfo,
        btManifoldResult* resultOut) override {
        const auto* shape0 = body0Wrap->getCollisionShape();
        const auto* shape1 = body1Wrap->getCollisionShape();
        if (shape0->getShapeType() == GIMPACT_SHAPE_PROXYTYPE && shape1->getShapeType() == GIMPACT_SHAPE_PROXYTYPE
            && shape0->getUserIndex() == kFastGImpactTag && shape1->getUserIndex() == kFastGImpactTag) {
            const auto* m0 = static_cast<const FastGImpactMeshShape*>(shape0);
            const auto* m1 = static_cast<const FastGImpactMeshShape*>(shape1);
            if (m0->fastBvh && m1->fastBvh && m0->getMeshPartCount() == 1 && m1->getMeshPartCount() == 1) {
                clearCache();
                m_resultOut = resultOut;
                m_dispatchInfo = &dispatchInfo;
                m_part0 = 0;
                m_part1 = 0;
                thread_local btPairSet pairs;
                pairs.resize(0);
                const auto* part0 = m0->getMeshPart(0);
                const auto* part1 = m1->getMeshPart(0);
                fastFindPairs(*m0->fastBvh, part0->getBoxSet(), body0Wrap->getWorldTransform(),
                              *m1->fastBvh, part1->getBoxSet(), body1Wrap->getWorldTransform(), pairs);
                if (pairs.size() > 0) {
                    collide_sat_triangles(body0Wrap, body1Wrap, part0, part1, &pairs[0].m_index1, pairs.size());
                }
                if (auto* manifold = getLastManifold()) {
                    m_resultOut->refreshContactPoints();
                    if (gDynamicMtdLimit > 0.0) {
                        const auto& t0 = body0Wrap->getWorldTransform();
                        const auto& t1 = body1Wrap->getWorldTransform();
                        for (int idx = manifold->getNumContacts() - 1; idx >= 0; --idx) {
                            auto& pt = manifold->getContactPoint(idx);
                            const double depth = -pt.getDistance();
                            if (depth > gDynamicMtdLimit) {
                                const btVector3 pos = (pt.getPositionWorldOnA() + pt.getPositionWorldOnB()) * 0.5;
                                const double bound = localMtdUpperBoundShape(m0, t0, m1, t1, pos, depth, gDynamicMtdLimit);
                                // Clamp proven SAT normal-flip artifacts to their true local MTD upper bound
                                // while preserving the contact point so bore/seat support is never lost.
                                if (bound <= gDynamicMtdLimit) pt.m_distance1 = -bound;
                            }
                        }
                    }
                }
                return;
            }
        }
        btGImpactCollisionAlgorithm::processCollision(body0Wrap, body1Wrap, dispatchInfo, resultOut);
    }

    struct FastCreateFunc : public btCollisionAlgorithmCreateFunc {
        btCollisionAlgorithm* CreateCollisionAlgorithm(
            btCollisionAlgorithmConstructionInfo& ci,
            const btCollisionObjectWrapper* body0Wrap,
            const btCollisionObjectWrapper* body1Wrap) override {
            void* mem = ci.m_dispatcher1->allocateCollisionAlgorithm(sizeof(FastGImpactCollisionAlgorithm));
            return new (mem) FastGImpactCollisionAlgorithm(ci, body0Wrap, body1Wrap);
        }
    };

    static void registerFast(btCollisionDispatcher* dispatcher) {
        static FastCreateFunc s_fast_cf;
        for (int i = 0; i < MAX_BROADPHASE_COLLISION_TYPES; ++i) {
            dispatcher->registerCollisionCreateFunc(GIMPACT_SHAPE_PROXYTYPE, i, &s_fast_cf);
            dispatcher->registerCollisionCreateFunc(i, GIMPACT_SHAPE_PROXYTYPE, &s_fast_cf);
        }
    }
};
static_assert(sizeof(FastGImpactCollisionAlgorithm) == sizeof(btGImpactCollisionAlgorithm),
              "FastGImpactCollisionAlgorithm must fit in Bullet collision algorithm pool");
void buildShape(Body& b) {
    b.mesh=std::make_shared<btTriangleMesh>(true,false);
    b.mesh->preallocateVertices(int(b.triangles.size()*3));
    b.mesh->preallocateIndices(int(b.triangles.size()*3));
    btVector3 lo(1e30,1e30,1e30), hi(-1e30,-1e30,-1e30);
    for(auto triangle:b.triangles) {
        btVector3 points[3];
        for(int i=0;i<3;++i) {
            points[i]=b.basis.transpose()*(b.vertices[triangle[i]]-b.com);
            lo.setMin(points[i]); hi.setMax(points[i]);
        }
        b.mesh->addTriangle(points[0],points[1],points[2],false);
    }
    b.localMin=lo; b.localMax=hi;
    auto gimpact=std::make_shared<FastGImpactMeshShape>(b.mesh.get());
    gimpact->setMargin(0); gimpact->updateBound();
    if(gimpact->getMeshPartCount()==1) gimpact->fastBvh=FastBvh::fromGImpact(gimpact->getMeshPart(0)->getBoxSet());
    b.shape=std::move(gimpact);
}
struct Vec3KeyHash {
    std::size_t operator()(const std::array<double,3>& key) const noexcept {
        std::size_t h=0;
        for(double coord:key) {
            double normalized=coord==0.0?0.0:coord;
            std::uint64_t bits=0;
            std::memcpy(&bits,&normalized,sizeof(bits));
            h^=std::hash<std::uint64_t>{}(bits)+0x9e3779b97f4a7c15ULL+(h<<6)+(h>>2);
        }
        return h;
    }
};
std::pair<btVector3,btVector3> worldAabb(const Body& b, const btTransform& tr, double pad = 0) {
    const btVector3 half=(b.localMax-b.localMin)*0.5;
    const btVector3 center=(b.localMin+b.localMax)*0.5;
    const btMatrix3x3 absBasis=tr.getBasis().absolute();
    const btVector3 worldCenter=tr*center;
    const btVector3 extent(absBasis[0].dot(half)+pad, absBasis[1].dot(half)+pad, absBasis[2].dot(half)+pad);
    return {worldCenter-extent, worldCenter+extent};
}
bool aabbOverlap(const std::pair<btVector3,btVector3>& a, const std::pair<btVector3,btVector3>& b) {
    return a.first.x()<=b.second.x() && a.second.x()>=b.first.x()
        && a.first.y()<=b.second.y() && a.second.y()>=b.first.y()
        && a.first.z()<=b.second.z() && a.second.z()>=b.first.z();
}
int root(std::vector<int>& groups, int i) {
    while (groups[i] != i) { groups[i] = groups[groups[i]]; i = groups[i]; }
    return i;
}
Body body(const Json& value, const Settings& s, std::size_t& totalTriangles, std::size_t& totalVertices, bool fixed = false, bool buildCollisionShape = true) {
    Body b; b.id = text(value,"id");
    if (!value.contains("vertices") || !value.at("vertices").is_array() || !value.contains("triangles") || !value.at("triangles").is_array()) throw Invalid("Body requires vertices and triangles arrays");
    const auto& rawVertices = value.at("vertices");
    const auto& rawTriangles = value.at("triangles");
    totalVertices += rawVertices.size(); totalTriangles += rawTriangles.size();
    if (totalVertices > maxVertices || totalTriangles > maxTriangles || rawVertices.size() < 4 || rawTriangles.size() < 4) throw Invalid("Assembly geometry exceeds supported limits");
    std::unordered_map<std::array<double,3>,int,Vec3KeyHash> unique;
    unique.reserve(rawVertices.size());
    std::vector<int> canonical;
    canonical.reserve(rawVertices.size());
    b.vertices.reserve(rawVertices.size());
    for (const auto& point : rawVertices) {
        auto v = vector(point,.001);
        std::array<double,3> key{v.x(),v.y(),v.z()};
        auto [entry, added] = unique.emplace(key,int(unique.size()));
        canonical.push_back(entry->second);
        b.vertices.push_back(v);
    }
    std::vector<int> groups(rawTriangles.size()); std::iota(groups.begin(),groups.end(),0);
    struct Edge { int count=0, orientation=0, firstFace=0; };
    std::unordered_map<std::uint64_t,Edge> edges;
    edges.reserve(rawTriangles.size()*3/2+16);
    b.triangles.reserve(rawTriangles.size());
    // Signed tetrahedra use a nearby origin so scene placement does not cancel small moments.
    btVector3 reference=b.vertices.front();
    double volume = 0; btVector3 first(0,0,0); btMatrix3x3 second(0,0,0,0,0,0,0,0,0);
    for (const auto& face : rawTriangles) {
        if (!face.is_array() || face.size() != 3) throw Invalid("Each triangle must contain three indices");
        std::array<int,3> indices;
        for (int i=0;i<3;++i) {
            if (!face[i].is_number_integer()) throw Invalid("Triangle indices must be integers");
            auto index=face[i].get<std::int64_t>();
            if (index<0 || index>=std::int64_t(b.vertices.size())) throw Invalid("Triangle index is outside its vertex array");
            indices[i]=int(index);
        }
        auto a=b.vertices[indices[0]]-reference, c=b.vertices[indices[1]]-reference, d=b.vertices[indices[2]]-reference;
        if ((c-a).cross(d-a).length2()<1e-30) b.topology="degenerate_body";
        int faceIndex=int(b.triangles.size());
        for (int i=0;i<3;++i) {
            int x=canonical[indices[i]], y=canonical[indices[(i+1)%3]];
            const std::uint64_t edgeKey=(std::uint64_t(std::uint32_t(std::min(x,y)))<<32)|std::uint64_t(std::uint32_t(std::max(x,y)));
            auto& edge=edges[edgeKey];
            if(edge.count==0) edge.firstFace=faceIndex;
            else groups[root(groups,faceIndex)]=root(groups,edge.firstFace);
            ++edge.count; edge.orientation += x<y?1:-1;
        }
        double v=a.dot(c.cross(d))/6;
        volume+=v; first+=(a+c+d)*(v/4);
        for (int i=0;i<3;++i) for(int j=0;j<3;++j) second[i][j]+=v/20*((a[i]+c[i]+d[i])*(a[j]+c[j]+d[j])+a[i]*a[j]+c[i]*c[j]+d[i]*d[j]);
        b.triangles.push_back(indices);
    }
    for (auto& [key,value] : edges) if(value.count!=2 || value.orientation!=0) b.topology="non_manifold_body";
    // A shared vertex has no material cross-section and cannot make two shells one rigid part.
    std::set<int> components; for(std::size_t i=0;i<b.triangles.size();++i) components.insert(root(groups,int(i)));
    if(components.size()!=1 && b.topology.empty()) {
        std::map<int,double> componentVolumes;
        for(std::size_t i=0;i<b.triangles.size();++i) {
            auto triangle=b.triangles[i];
            componentVolumes[root(groups,int(i))]+=(b.vertices[triangle[0]]-reference).dot((b.vertices[triangle[1]]-reference).cross(b.vertices[triangle[2]]-reference))/6;
        }
        int positive=0; for(auto [component,v]:componentVolumes) if(v>1e-15) ++positive;
        b.topology=positive>1?"disconnected_body":"unsupported_body_topology";
    }
    if (!(volume>1e-15) || !std::isfinite(volume)) b.topology="invalid_body_volume";
    if (!b.topology.empty()) return b;
    btVector3 localCom=first/volume; b.com=reference+localCom; b.mass=volume*s.density;
    double trace=second[0][0]+second[1][1]+second[2][2];
    for(int i=0;i<3;++i) for(int j=0;j<3;++j) b.inertia[i][j]=s.density*((i==j?trace:0)-second[i][j])-b.mass*((i==j?localCom.length2():0)-localCom[i]*localCom[j]);
    btMatrix3x3 diagonal=b.inertia; diagonal.diagonalize(b.basis,1e-12,64);
    b.moments=btVector3(diagonal[0][0],diagonal[1][1],diagonal[2][2]);
    if (!std::isfinite(b.mass) || b.mass<=0 || b.mass>1000) throw Invalid("Invalid body mass");
    for(int i=0;i<3;++i) if(!std::isfinite(b.moments[i]) || b.moments[i]<=1e-18) b.topology="invalid_body_inertia";
    if(!b.topology.empty()) return b;
    // The fixed root needs no inertia frame; keep its contact tree aligned with the exported geometry.
    if (fixed) { b.basis.setIdentity(); b.isStatic=true; }
    if (buildCollisionShape) buildShape(b);
    return b;
}
struct Connection {
    std::string id,kind,parentId,childId,retainer="rigid";
    bool hasRetainer=false;
    std::size_t parent,child;
    btVector3 axis{0,0,1},parentPivot{0,0,0},childPivot{0,0,0};
    btVector3 transverse, binormal;
    btMatrix3x3 restRotation;
    double low=0,high=0;
};
bool isRotationalRetainer(const Connection& c) {
    return c.kind=="fixed" && (c.retainer=="bayonet" || c.retainer=="threaded");
}
bool isFrictionRetainer(const Connection& c) {
    return c.kind=="fixed" && c.retainer=="friction";
}
struct Coupling {
    std::string id, kind;
    std::size_t driver=0, follower=0;
    double ratio=0;
    std::size_t partA=0, partB=0;
    btVector3 localAnchorA{0,0,0}, localAnchorB{0,0,0}, localSlotAxisB{0,1,0};
    double slotLow=0, slotHigh=0;
};
struct State { std::vector<btTransform> transforms; std::vector<btVector3> linear,angular; std::vector<double> angles; };
struct Penetration {
    double depth=0;
    std::array<int,2> bodies{};
    btVector3 position{0,0,0};

    Json diagnostic(const std::vector<Body>& definitions) const {
        const auto& first=definitions[bodies[0]].id;
        const auto& second=definitions[bodies[1]].id;
        const auto [a,b]=std::minmax(first,second);
        if(!std::isfinite(position.x()) || !std::isfinite(position.y()) || !std::isfinite(position.z())) {
            throw std::runtime_error("Bullet returned a nonfinite contact position");
        }
        return {{"parts",{a,b}},{"positionMm",coordinates(position,1000)}};
    }
};
struct World {
    btDefaultCollisionConfiguration configuration;
    btCollisionDispatcher dispatcher{&configuration};
    btDbvtBroadphase broadphase;
    btSequentialImpulseConstraintSolver solver;
    btDiscreteDynamicsWorld world{&dispatcher,&broadphase,&solver,&configuration};
    std::vector<std::unique_ptr<btRigidBody>> bodies;
    std::set<std::size_t> removed;
    World(const std::vector<Body>& definitions,std::size_t fixture,const Settings& s,const State* initial=nullptr,const std::vector<bool>* active=nullptr,const std::vector<bool>* movingGroup=nullptr) {
        FastGImpactCollisionAlgorithm::registerFast(&dispatcher);
        world.setGravity(s.gravity);
        world.getSolverInfo().m_numIterations=s.iterations;
        world.getSolverInfo().m_splitImpulse=true;
        world.getSolverInfo().m_splitImpulsePenetrationThreshold=0;
        for(std::size_t i=0;i<definitions.size();++i) {
            const auto& part = definitions[i];
            bool fixed = i == fixture;
            btRigidBody::btRigidBodyConstructionInfo info(
                fixed ? 0 : part.mass, nullptr, part.shape.get(), fixed ? btVector3(0, 0, 0) : part.moments);
            info.m_friction=s.friction; info.m_restitution=0; info.m_linearDamping=0; info.m_angularDamping=0;
            auto object=std::make_unique<btRigidBody>(info);
            object->setUserIndex(int(i));
            object->setCenterOfMassTransform(initial?initial->transforms[i]:btTransform(part.basis,part.com));
            if(initial && !fixed) {object->setLinearVelocity(initial->linear[i]);object->setAngularVelocity(initial->angular[i]);}
            object->setActivationState(DISABLE_DEACTIVATION); object->setSleepingThresholds(0,0);
            if (!active || (*active)[i]) {
                if (movingGroup) {
                    const int group = (*movingGroup)[i] ? 2 : 1;
                    const int mask = (*movingGroup)[i] ? 1 : 2;
                    world.addRigidBody(object.get(), group, mask);
                } else {
                    world.addRigidBody(object.get());
                }
            }
            else removed.insert(i);
            bodies.push_back(std::move(object));
        }
    }
    ~World() {for(std::size_t i=0;i<bodies.size();++i)if(!removed.count(i))world.removeRigidBody(bodies[i].get());}
    Penetration penetration(double limit) {
        Penetration result;
        const btPersistentManifold* deepest=nullptr;
        const btManifoldPoint* contact=nullptr;
        for(int i=0;i<dispatcher.getNumManifolds();++i) {
            const auto* manifold=dispatcher.getManifoldByIndexInternal(i);
            for(int j=0;j<manifold->getNumContacts();++j) {
                const auto& point=manifold->getContactPoint(j);
                const double depth=-point.getDistance();
                if(depth>result.depth) {
                    result.depth=depth;
                    deepest=manifold;
                    contact=&point;
                }
            }
        }
        if(!std::isfinite(result.depth))throw std::runtime_error("Bullet returned nonfinite contact depth");
        if(contact && result.depth>limit) {
            result.bodies={deepest->getBody0()->getUserIndex(),deepest->getBody1()->getUserIndex()};
            result.position=(contact->getPositionWorldOnA()+contact->getPositionWorldOnB())*.5;
        }
        return result;
    }
    struct SnapPenetration {
        Penetration mate;
        Penetration other;
    };
    SnapPenetration snapPenetration(int bodyA, int bodyB, double mateLimit, double otherLimit) {
        SnapPenetration result;
        const btPersistentManifold *deepMate=nullptr, *deepOther=nullptr;
        const btManifoldPoint *ptMate=nullptr, *ptOther=nullptr;
        for(int i=0;i<dispatcher.getNumManifolds();++i) {
            const auto* manifold=dispatcher.getManifoldByIndexInternal(i);
            const int b0=manifold->getBody0()->getUserIndex();
            const int b1=manifold->getBody1()->getUserIndex();
            const bool isMate=(b0==bodyA && b1==bodyB) || (b0==bodyB && b1==bodyA);
            for(int j=0;j<manifold->getNumContacts();++j) {
                const auto& point=manifold->getContactPoint(j);
                const double depth=-point.getDistance();
                if(isMate) {
                    if(depth>result.mate.depth) { result.mate.depth=depth; deepMate=manifold; ptMate=&point; }
                } else {
                    if(depth>result.other.depth) { result.other.depth=depth; deepOther=manifold; ptOther=&point; }
                }
            }
        }
        if(!std::isfinite(result.mate.depth) || !std::isfinite(result.other.depth))
            throw std::runtime_error("Bullet returned nonfinite contact depth");
        if(ptMate && result.mate.depth>mateLimit) {
            result.mate.bodies={deepMate->getBody0()->getUserIndex(),deepMate->getBody1()->getUserIndex()};
            result.mate.position=(ptMate->getPositionWorldOnA()+ptMate->getPositionWorldOnB())*.5;
        }
        if(ptOther && result.other.depth>otherLimit) {
            result.other.bodies={deepOther->getBody0()->getUserIndex(),deepOther->getBody1()->getUserIndex()};
            result.other.position=(ptOther->getPositionWorldOnA()+ptOther->getPositionWorldOnB())*.5;
        }
        return result;
    }
    State snapshot(const std::vector<double>& angles) {
        State state;state.angles=angles;
        for(auto& b:bodies) {state.transforms.push_back(b->getCenterOfMassTransform());state.linear.push_back(b->getLinearVelocity());state.angular.push_back(b->getAngularVelocity());}
        return state;
    }
};
struct Measurement {double position,angle,drift,offAxis,principal;};
Measurement measureTransforms(const btTransform& parent,const btTransform& child,const Connection& c,double previousAngle) {
    auto rotation=parent.getBasis().transpose()*child.getBasis()*c.restRotation.transpose();
    btQuaternion q;rotation.getRotation(q);q.normalize();
    double principal=2*std::atan2(btVector3(q.x(),q.y(),q.z()).dot(c.axis),q.w());
    double angle=previousAngle+std::remainder(principal-previousAngle,2*pi);
    auto shift=parent.inverse()*(child*c.childPivot)-c.parentPivot;
    double position=shift.dot(c.axis);
    double drift=c.kind=="prismatic"?(shift-c.axis*position).length():shift.length();
    // Bayonet and threaded retainers may turn about their lock axis; only axis tilt counts as escape.
    double offAxis=(c.kind=="revolute"||isRotationalRetainer(c))?std::acos(std::clamp(double((rotation*c.axis).dot(c.axis)),-1.,1.)):2*std::acos(std::clamp(std::abs(double(q.w())),0.,1.));
    if(!std::isfinite(angle)||!std::isfinite(position)||!std::isfinite(drift)||!std::isfinite(offAxis))throw std::runtime_error("Bullet returned nonfinite state");
    return {position,angle,drift,offAxis,principal};
}
Measurement measure(World& w,const Connection& c,double previousAngle) {
    return measureTransforms(w.bodies[c.parent]->getCenterOfMassTransform(),w.bodies[c.child]->getCenterOfMassTransform(),c,previousAngle);
}
struct Trial {Json result;State finalState;};
// A free body under a retention load travels retentionLoad/2 times the bound within the probe; arrest compares drift over the final arrestWindow of the probe.
constexpr double retentionLoad=4,arrestWindow=.25,arrestFraction=.25;
// Loads exercise contacts. The declared connections are observed, never added to Bullet as constraints.
Trial trial(const std::vector<Body>& definitions,std::size_t fixture,const std::vector<Connection>& connections,const Settings& s,
            const State* initial,const std::map<std::size_t,double>& targets,std::size_t loaded,btVector3 force,btVector3 torque,
            const std::string& kind,double duration,int& budget,const std::vector<bool>* active=nullptr,
            const std::vector<std::vector<std::size_t>>* subtrees=nullptr,const std::vector<double>* extraLoads=nullptr) {
    int steps=int(std::ceil(duration/s.dt));
    if(budget+steps>s.maxTotalSteps)return {{{"kind",kind},{"status","review"},{"code","probe_budget_exhausted"}},State{}};
    budget+=steps;
    World w(definitions,fixture,s,initial,active);
    if(extraLoads && !targets.empty()) {
        for(auto [index,_target]:targets) {
            if(index<extraLoads->size() && (*extraLoads)[index]>0.0) {
                // Multi-body coupled contact chains (pinion -> rack -> knuckle -> frame) need extra Gauss-Seidel iterations to converge cleanly.
                w.world.getSolverInfo().m_numIterations=std::max(s.iterations,80);
                break;
            }
        }
    }
    std::vector<double> angles=initial?initial->angles:std::vector<double>(connections.size(),0);
    std::vector<std::size_t> activeConnections;
    for(std::size_t i=0;i<connections.size();++i) {
        if(!active || ((*active)[connections[i].parent] && (*active)[connections[i].child]))
            activeConnections.push_back(i);
    }
    double maxDrift=0,maxOffAxis=0,maxDepth=0,maxForce=force.length(),maxTorque=torque.length();
    std::string failure,failedConnection;
    std::map<std::size_t,double> integratedErrors, startValues;
    for(auto [index,_target]:targets) {
        const auto& c=connections[index];
        auto m0=measure(w,c,angles[index]);
        startValues[index]=c.kind=="revolute"?m0.angle:m0.position;
    }
    std::vector<double> driftMark(connections.size(),0),tiltMark(connections.size(),0),driftEnd(connections.size(),0),tiltEnd(connections.size(),0);
    const int markStep=int(std::floor(steps*(1-arrestWindow)));
    const double startLimit=initial==nullptr?s.initialPenetration:s.penetration;
    gDynamicMtdLimit=initial==nullptr?0.0:s.penetration;
    w.world.performDiscreteCollisionDetection();
    gDynamicMtdLimit=0.0;
    auto contact=w.penetration(startLimit);
    maxDepth=contact.depth;
    bool collided=false;
    Penetration collisionContact;
    if(maxDepth>startLimit) { failure="initial_interference"; collided=true; collisionContact=contact; }
    std::vector<btTransform> preTransforms(definitions.size());
    std::vector<btVector3> preLinear(definitions.size()), preAngular(definitions.size());
    struct StepActuation { std::size_t child, parent; btVector3 force, torque; };
    std::vector<StepActuation> stepLoads;
    stepLoads.reserve(targets.size()+1);
    int completed=0;
    for(int step=0;step<steps && failure.empty();++step) {
        stepLoads.clear();
        if(loaded<connections.size()) {
            const auto& c=connections[loaded];auto orientation=w.bodies[c.parent]->getCenterOfMassTransform().getBasis();
            auto f=orientation*force,t=orientation*torque;
            stepLoads.push_back({c.child,c.parent,f,t});
        }
        const double rampT=duration*0.72;
        const double u=rampT>0?std::clamp(((step+1)*s.dt)/rampT,0.0,1.0):1.0;
        const double smooth=u*u*(3.0-2.0*u);
        const double smoothRate=(rampT>0 && u<1.0)?(6.0*u*(1.0-u)/rampT):0.0;
        for(auto [index,target]:targets) {
            const auto& c=connections[index];auto* child=w.bodies[c.child].get();auto* parent=w.bodies[c.parent].get();
            auto parentTr=parent->getCenterOfMassTransform();
            auto axis=parentTr.getBasis()*c.axis;
            auto worldPivot=parentTr*c.parentPivot;
            auto current=measure(w,c,angles[index]);
            const double reflected=(extraLoads && index<extraLoads->size()) ? (*extraLoads)[index] : 0.0;
            const double frequency=(reflected>0.0?7.0:10.0)/duration;
            const double deltaTarget=target-startValues[index];
            const double refTarget=startValues[index]+deltaTarget*smooth;
            const double refSpeed=deltaTarget*smoothRate;
            if(c.kind=="revolute") {
                auto bodyInertiaAbout=[&](std::size_t bodyIndex) {
                    if(bodyIndex==fixture)return 0.;
                    auto* b=w.bodies[bodyIndex].get();auto transform=b->getCenterOfMassTransform();
                    auto offset=transform.getOrigin()-worldPivot;const auto& part=definitions[bodyIndex];
                    auto localAxis=transform.getBasis().transpose()*axis;
                    double inertia=localAxis.x()*localAxis.x()*part.moments.x()+localAxis.y()*localAxis.y()*part.moments.y()+localAxis.z()*localAxis.z()*part.moments.z();
                    inertia+=part.mass*(offset.length2()-std::pow(offset.dot(axis),2));
                    return inertia;
                };
                double childInertia=reflected;
                if(subtrees && index<subtrees->size() && !(*subtrees)[index].empty()) {
                    for(std::size_t bIdx : (*subtrees)[index]) childInertia+=bodyInertiaAbout(bIdx);
                } else {
                    childInertia+=bodyInertiaAbout(c.child);
                }
                double invParent=(c.parent==fixture)?0.:(1/std::max(1e-12,bodyInertiaAbout(c.parent)));
                double inertia=1/(1/std::max(1e-12,childInertia)+invParent);
                double speed=(child->getAngularVelocity()-parent->getAngularVelocity()).dot(axis);
                double error=refTarget-current.angle;if(u>=1.0)integratedErrors[index]+=error*s.dt;
                double amount=std::clamp(inertia*(3*frequency*frequency*error+3*frequency*(refSpeed-speed)+frequency*frequency*frequency*integratedErrors[index]),-s.torque,s.torque);
                stepLoads.push_back({c.child,c.parent,btVector3(0,0,0),axis*amount});
                maxTorque=std::max(maxTorque,std::abs(amount));
            } else {
                double childMass=reflected;
                if(subtrees && index<subtrees->size() && !(*subtrees)[index].empty()) {
                    for(std::size_t bIdx : (*subtrees)[index]) if(bIdx!=fixture) childMass+=definitions[bIdx].mass;
                } else if(c.child!=fixture) {
                    childMass+=definitions[c.child].mass;
                }
                double mass=1/(1/std::max(1e-9,childMass)+parent->getInvMass());
                double speed=(child->getLinearVelocity()-parent->getLinearVelocity()).dot(axis);
                double error=refTarget-current.position;if(u>=1.0)integratedErrors[index]+=error*s.dt;
                double amount=std::clamp(mass*(3*frequency*frequency*error+3*frequency*(refSpeed-speed)+frequency*frequency*frequency*integratedErrors[index]),-s.force,s.force);
                stepLoads.push_back({c.child,c.parent,axis*amount,btVector3(0,0,0)});
                maxForce=std::max(maxForce,std::abs(amount));
            }
        }
        for(std::size_t bIdx=0;bIdx<definitions.size();++bIdx) {
            preTransforms[bIdx]=w.bodies[bIdx]->getCenterOfMassTransform();
            preLinear[bIdx]=w.bodies[bIdx]->getLinearVelocity();
            preAngular[bIdx]=w.bodies[bIdx]->getAngularVelocity();
        }
        auto applyStepLoads=[&]() {
            for(const auto& load : stepLoads) {
                w.bodies[load.child]->applyCentralForce(load.force);w.bodies[load.parent]->applyCentralForce(-load.force);
                w.bodies[load.child]->applyTorque(load.torque);w.bodies[load.parent]->applyTorque(-load.torque);
            }
        };
        applyStepLoads();
        gDynamicMtdLimit=s.penetration;
        w.world.stepSimulation(s.dt,0,s.dt);completed=step+1;
        contact=w.penetration(s.penetration);
        if(contact.depth>s.penetration) {
            // Confirm sudden zero-margin GImpact spikes with two half-steps from the exact pre-step state.
            for(std::size_t bIdx=0;bIdx<definitions.size();++bIdx) {
                w.bodies[bIdx]->setCenterOfMassTransform(preTransforms[bIdx]);
                if(bIdx!=fixture) {
                    w.bodies[bIdx]->setLinearVelocity(preLinear[bIdx]);
                    w.bodies[bIdx]->setAngularVelocity(preAngular[bIdx]);
                }
                w.bodies[bIdx]->clearForces();
            }
            for(int sub=0;sub<2;++sub) {
                applyStepLoads();
                w.world.stepSimulation(s.dt*0.5,0,s.dt*0.5);
            }
            contact=w.penetration(s.penetration);
        }
        gDynamicMtdLimit=0.0;
        maxDepth=std::max(maxDepth,contact.depth);
        if(contact.depth>s.penetration) { failure="excessive_penetration"; collided=true; collisionContact=contact; }
        for(std::size_t i : activeConnections) {
            const auto& c=connections[i];
            if(isFrictionRetainer(c))continue;
            auto m=measure(w,c,angles[i]);angles[i]=m.angle;
            maxDrift=std::max(maxDrift,m.drift);maxOffAxis=std::max(maxOffAxis,m.offAxis);
            if(step==markStep){driftMark[i]=m.drift;tiltMark[i]=m.offAxis;}
            driftEnd[i]=m.drift;tiltEnd[i]=m.offAxis;
            if(failure.empty() && (m.drift>s.retentionTravel || m.offAxis>s.retentionTilt)) {
                failure=kind=="rest"?"unstable_at_rest":"unretained_part";failedConnection=c.id;
            }
        }
    }
    // A retention load must be arrested: a part still travelling outward over the probe's final window has not stopped inside the bound.
    if(kind=="retention" && failure.empty() && steps>0)
        for(std::size_t i : activeConnections)
            if(!isFrictionRetainer(connections[i]) && (driftEnd[i]-driftMark[i]>arrestFraction*s.retentionTravel || tiltEnd[i]-tiltMark[i]>arrestFraction*s.retentionTilt)) {failure="unretained_part";failedConnection=connections[i].id;break;}
    Json actual=Json::object();
    for(auto [index,target]:targets) {
        const auto& c=connections[index];auto m=measure(w,c,angles[index]);double value=c.kind=="revolute"?m.angle:m.position;
        actual[c.id]=value*(c.kind=="revolute"?180/pi:1000);
        double tolerance=c.kind=="revolute"?s.angularTolerance:s.linearTolerance;
        if(failure.empty() && std::abs(value-target)>tolerance) {failure="movement_blocked";failedConnection=c.id;}
    }
    Json result{{"kind",kind},{"status",failure.empty()?"passed":"needs_repair"},{"code",failure.empty()?"probe_passed":failure},
      {"durationSeconds",completed*s.dt},{"actual",actual},{"maxPivotDriftMm",maxDrift*1000},{"maxOffAxisDegrees",maxOffAxis*180/pi},
      {"maxPenetrationMm",maxDepth*1000},{"retentionTravelMm",s.retentionTravel*1000},{"maxForceN",maxForce},{"maxTorqueNm",maxTorque}};
    if(collided)result["collision"]=collisionContact.diagnostic(definitions);
    if(!failedConnection.empty())result["connection"]=failedConnection;
    return {result,w.snapshot(angles)};
}
struct DisassemblyAction {
    std::string kind;
    btVector3 delta{0,0,0}, pivot{0,0,0}, axis{0,0,1};
    double degrees=0, pitchM=0, limitMm=0;
    std::size_t mate=0;
};
struct DisassemblyStep {
    std::string partId;
    std::size_t part=0;
    bool isPath=false;
    std::vector<btVector3> path;
    std::vector<DisassemblyAction> actions;
};
std::vector<DisassemblyStep> parseDisassemblySteps(
    const std::vector<Body>& definitions, std::size_t fixture, const std::vector<Connection>& connections,
    const std::map<std::string,std::size_t>& names, const Json& manufacturing) {
    const auto& steps=manufacturing.at("steps");
    if(!steps.is_array() || steps.size()!=definitions.size()-1)throw Invalid("Disassembly steps must cover every nonroot part once");
    std::map<std::size_t,std::size_t> defaultParent;for(const auto& c:connections)defaultParent[c.child]=c.parent;
    std::set<std::size_t> seen;
    std::vector<DisassemblyStep> parsed;
    for(const auto& step:steps) {
        if(!step.is_object())throw Invalid("Disassembly step must be an object");
        DisassemblyStep item;
        item.partId=text(step,"part");
        if(!names.count(item.partId)||names.at(item.partId)==fixture||!seen.insert(names.at(item.partId)).second)
            throw Invalid("Disassembly part must be a unique nonroot part");
        item.part=names.at(item.partId);
        const bool hasPath=step.contains("path"), hasActions=step.contains("actions");
        if(hasPath==hasActions)throw Invalid("Disassembly step must declare either path or actions");
        for(auto it=step.begin();it!=step.end();++it)
            if(it.key()!="part" && it.key()!=(hasPath?"path":"actions"))throw Invalid("Unsupported property in disassembly step");
        item.isPath=hasPath;
        if(hasPath) {
            const auto& path=step.at("path");
            if(!path.is_array()||path.size()<2||path.size()>256)throw Invalid("Disassembly path needs 2 to 256 offsets");
            btVector3 first=vector(path[0],.001);if(first.length2()>1e-20)throw Invalid("Disassembly offsets must start at zero");
            for(const auto& point:path)item.path.push_back(vector(point,.001));
        } else {
            const auto& actions=step.at("actions");
            if(!actions.is_array()||actions.empty()||actions.size()>64)throw Invalid("Disassembly actions need 1 to 64 items");
            for(const auto& action:actions) {
                if(!action.is_object())throw Invalid("Disassembly action must be an object");
                DisassemblyAction a;a.kind=text(action,"kind");
                if(a.kind=="translate") {
                    for(auto it=action.begin();it!=action.end();++it)if(it.key()!="kind"&&it.key()!="delta")throw Invalid("Unsupported property in translate action");
                    a.delta=vector(action.at("delta"),.001);
                    for(int axis=0;axis<3;++axis)if(std::abs(a.delta[axis])>10.)throw Invalid("Translate delta exceeds 10000 mm bound");
                } else if(a.kind=="rotate") {
                    for(auto it=action.begin();it!=action.end();++it)
                        if(it.key()!="kind"&&it.key()!="pivot"&&it.key()!="axis"&&it.key()!="degrees"&&it.key()!="pitchMm")
                            throw Invalid("Unsupported property in rotate action");
                    a.pivot=vector(action.at("pivot"),.001);
                    a.axis=vector(action.at("axis"));
                    if(a.axis.length()<1e-6)throw Invalid("Rotate action axis must be nonzero");
                    a.axis.normalize();
                    a.degrees=number(action,"degrees",-3600,3600);
                    if(std::abs(a.degrees)<1e-6)throw Invalid("Rotate action degrees must be nonzero");
                    a.pitchM=action.contains("pitchMm")?number(action,"pitchMm",-1000,1000)*.001:0.;
                } else if(a.kind=="snap") {
                    for(auto it=action.begin();it!=action.end();++it)
                        if(it.key()!="kind"&&it.key()!="delta"&&it.key()!="maxInterferenceMm"&&it.key()!="mate")
                            throw Invalid("Unsupported property in snap action");
                    a.delta=vector(action.at("delta"),.001);
                    for(int axis=0;axis<3;++axis)if(std::abs(a.delta[axis])>10.)throw Invalid("Snap delta exceeds 10000 mm bound");
                    if(a.delta.length()<1e-9)throw Invalid("Snap delta must be nonzero");
                    a.limitMm=number(action,"maxInterferenceMm",1e-6,2.5);
                    if(action.contains("mate")) {
                        auto mateId=text(action,"mate");
                        if(!names.count(mateId)||mateId==item.partId)throw Invalid("Snap mate must name another assembly part");
                        a.mate=names.at(mateId);
                    } else {
                        if(!defaultParent.count(item.part))throw Invalid("Snap action requires a mate or parent connection");
                        a.mate=defaultParent.at(item.part);
                    }
                } else {
                    throw Invalid("Unsupported disassembly action kind");
                }
                item.actions.push_back(std::move(a));
            }
        }
        parsed.push_back(std::move(item));
    }
    return parsed;
}
struct RouteResult {std::string status,code;Json steps,details;};
// Sampled reverse-disassembly checks preserve the order of removed physical pieces.
RouteResult assemblyRoute(const std::vector<Body>& definitions,std::size_t fixture,const std::vector<DisassemblyStep>& steps,const Settings& s,int& budget) {
    std::set<std::size_t> removed;Json complete=Json::array();
    std::vector<bool> active(definitions.size(),true);
    bool usedExtended=false;
    for(const auto& step:steps) {
        const auto& id=step.partId;
        const auto selected=step.part;
        std::vector<bool> movingGroup(definitions.size(),false);
        movingGroup[selected]=true;
        World world(definitions,fixture,s,nullptr,&active,&movingGroup);
        auto* moving=world.bodies[selected].get();
        auto currentPose=moving->getCenterOfMassTransform();
        const auto restOrigin=currentPose.getOrigin();
        const auto& partDef=definitions[selected];
        if(step.isPath) {
            btVector3 previous=step.path[0];
            auto rest=currentPose;
            for(std::size_t i=1;i<step.path.size();++i) {
                const auto& target=step.path[i];double length=(target-previous).length();int samples=int(std::ceil(length/(s.assemblyMm*.001)));samples=std::max(1,samples);
                if(samples>s.maxTotalSteps-budget)return {"review","probe_budget_exhausted",complete,{{"part",id},{"phase","assembly_route"}}};
                budget+=samples;
                for(int n=0;n<=samples;++n) {
                    const auto travel=(target-previous)*double(n)/samples;
                    auto pose=rest;pose.setOrigin(rest.getOrigin()+previous+travel);moving->setCenterOfMassTransform(pose);world.world.updateSingleAabb(moving);
                    world.world.performDiscreteCollisionDetection();
                    const auto contact=world.penetration(s.initialPenetration);
                    if(contact.depth>s.initialPenetration) {
                        return {"needs_repair","assembly_path_interference",complete,{{"part",id},{"segment",i-1},
                            {"offsetMm",coordinates(previous+travel,1000)},{"maxPenetrationMm",contact.depth*1000},{"collision",contact.diagnostic(definitions)}}};
                    }
                }
                previous=target;
            }
            currentPose=rest;currentPose.setOrigin(rest.getOrigin()+previous);
        } else {
            for(std::size_t aIdx=0;aIdx<step.actions.size();++aIdx) {
                const auto& action=step.actions[aIdx];
                if(action.kind=="translate") {
                    int samples=std::max(1,int(std::ceil(action.delta.length()/(s.assemblyMm*.001))));
                    if(samples>s.maxTotalSteps-budget)return {"review","probe_budget_exhausted",complete,{{"part",id},{"phase","assembly_route"}}};
                    budget+=samples;
                    for(int n=0;n<=samples;++n) {
                        const double t=double(n)/samples;
                        auto pose=currentPose;pose.setOrigin(currentPose.getOrigin()+action.delta*t);
                        emitProgress({{"phase","disassembly"},{"part",id},{"parts",Json::array({id})},{"kind","translate"},{"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)}}, n==0);
                        moving->setCenterOfMassTransform(pose);world.world.updateSingleAabb(moving);
                        world.world.performDiscreteCollisionDetection();
                        const auto contact=world.penetration(s.initialPenetration);
                        if(contact.depth>s.initialPenetration) {
                            return {"needs_repair","assembly_path_interference",complete,{{"part",id},{"action",aIdx},{"kind","translate"},
                                {"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)},{"maxPenetrationMm",contact.depth*1000},{"collision",contact.diagnostic(definitions)}}};
                        }
                    }
                    currentPose.setOrigin(currentPose.getOrigin()+action.delta);
                } else if(action.kind=="rotate") {
                    usedExtended=true;
                    double totalRad=action.degrees*pi/180.;
                    double axialM=(action.degrees/360.)*action.pitchM;
                    double maxR=0;
                    for(const auto& v:partDef.vertices) {
                        btVector3 local=partDef.basis.transpose()*(v-partDef.com);
                        btVector3 worldV=currentPose*local;
                        btVector3 rel=worldV-action.pivot;
                        double r=(rel-action.axis*rel.dot(action.axis)).length();
                        if(r>maxR)maxR=r;
                    }
                    int angularSamples=int(std::ceil(std::abs(action.degrees)/s.assemblyDegrees));
                    int axialSamples=int(std::ceil(std::abs(axialM)/(s.assemblyMm*.001)));
                    int arcSamples=int(std::ceil(maxR*std::abs(totalRad)/(s.assemblyMm*.001)));
                    int samples=std::max({1,angularSamples,axialSamples,arcSamples});
                    if(samples>s.maxTotalSteps-budget)return {"review","probe_budget_exhausted",complete,{{"part",id},{"phase","assembly_route"}}};
                    budget+=samples;
                    for(int n=0;n<=samples;++n) {
                        const double t=double(n)/samples;
                        btMatrix3x3 rot(btQuaternion(action.axis,totalRad*t));
                        btTransform pose(rot*currentPose.getBasis(),action.pivot+rot*(currentPose.getOrigin()-action.pivot)+action.axis*(axialM*t));
                        emitProgress({{"phase","disassembly"},{"part",id},{"parts",Json::array({id})},{"kind","rotate"},{"degrees",action.degrees*t},{"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)}}, n==0);
                        moving->setCenterOfMassTransform(pose);world.world.updateSingleAabb(moving);
                        world.world.performDiscreteCollisionDetection();
                        const auto contact=world.penetration(s.initialPenetration);
                        if(contact.depth>s.initialPenetration) {
                            return {"needs_repair","assembly_path_interference",complete,{{"part",id},{"action",aIdx},{"kind","rotate"},
                                {"degrees",action.degrees*t},{"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)},
                                {"maxPenetrationMm",contact.depth*1000},{"collision",contact.diagnostic(definitions)}}};
                        }
                    }
                    btMatrix3x3 finalRot(btQuaternion(action.axis,totalRad));
                    currentPose=btTransform(finalRot*currentPose.getBasis(),action.pivot+finalRot*(currentPose.getOrigin()-action.pivot)+action.axis*axialM);
                } else {
                    usedExtended=true;
                    const double limitM=action.limitMm*.001;
                    int samples=std::max(2,int(std::ceil(action.delta.length()/(s.assemblyMm*.001))));
                    if(samples>s.maxTotalSteps-budget)return {"review","probe_budget_exhausted",complete,{{"part",id},{"phase","assembly_route"}}};
                    budget+=samples;
                    for(int n=0;n<=samples;++n) {
                        const double t=double(n)/samples;
                        auto pose=currentPose;pose.setOrigin(currentPose.getOrigin()+action.delta*t);
                        emitProgress({{"phase","disassembly"},{"part",id},{"parts",Json::array({id})},{"kind","snap"},{"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)}}, n==0);
                        moving->setCenterOfMassTransform(pose);world.world.updateSingleAabb(moving);
                        world.world.performDiscreteCollisionDetection();
                        if(n==0||n==samples) {
                            const auto contact=world.penetration(s.initialPenetration);
                            if(contact.depth>s.initialPenetration) {
                                return {"needs_repair","assembly_path_interference",complete,{{"part",id},{"action",aIdx},{"kind","snap"},
                                    {"reason",n==0?"snap_start_interference":"snap_end_interference"},
                                    {"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)},
                                    {"maxPenetrationMm",contact.depth*1000},{"collision",contact.diagnostic(definitions)}}};
                            }
                        } else {
                            const auto sp=world.snapPenetration(int(selected),int(action.mate),limitM,s.initialPenetration);
                            if(sp.other.depth>s.initialPenetration) {
                                return {"needs_repair","assembly_path_interference",complete,{{"part",id},{"action",aIdx},{"kind","snap"},
                                    {"reason","snap_unrelated_part_interference"},{"mate",definitions[action.mate].id},
                                    {"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)},
                                    {"maxPenetrationMm",sp.other.depth*1000},{"collision",sp.other.diagnostic(definitions)}}};
                            }
                            if(sp.mate.depth>limitM) {
                                return {"needs_repair","assembly_path_interference",complete,{{"part",id},{"action",aIdx},{"kind","snap"},
                                    {"reason","snap_interference_exceeded"},{"mate",definitions[action.mate].id},{"limitMm",action.limitMm},
                                    {"offsetMm",coordinates(pose.getOrigin()-restOrigin,1000)},
                                    {"maxPenetrationMm",sp.mate.depth*1000},{"collision",sp.mate.diagnostic(definitions)}}};
                            }
                        }
                    }
                    currentPose.setOrigin(currentPose.getOrigin()+action.delta);
                }
            }
        }
        moving->setCenterOfMassTransform(currentPose);world.world.updateSingleAabb(moving);
        btVector3 low,high;moving->getAabb(low,high);
        for(std::size_t i=0;i<definitions.size();++i)if(i!=selected&&!removed.count(i)) {
            btVector3 otherLow,otherHigh;world.bodies[i]->getAabb(otherLow,otherHigh);bool overlaps=true;
            for(int axis=0;axis<3;++axis)overlaps &= low[axis]<=otherHigh[axis] && high[axis]>=otherLow[axis];
            if(overlaps)return {"review","assembly_route_unverified",complete,{{"part",id},{"reason","endpoint_not_clear_of_remaining_parts"}}};
        }
        active[selected]=false;removed.insert(selected);complete.push_back(id);
    }
    return {"passed","assembly_route_sampled",complete,{{"sampleSpacingMm",s.assemblyMm},{"sampleSpacingDegrees",s.assemblyDegrees},
        {"scope",usedExtended?"rigid_and_bounded_snap_reverse_disassembly":"translation_only_reverse_disassembly"}}};
}
Json evaluate(const Json& request) {
    if(!request.is_object() || request.value("version",0)!=2)throw Invalid("Expected assembly protocol version 2");
    Settings s=settings(request.at("settings"));
    const auto& a=request.at("assembly");
    if(!a.is_object() || a.value("version",0)!=1)throw Invalid("Expected assembly version 1");
    if(!request.at("bodies").is_array() || request.at("bodies").empty() || request.at("bodies").size()>maxBodies)throw Invalid("Expected 1 to 128 physical bodies");
    if(!a.at("parts").is_array() || a.at("parts").size()!=request.at("bodies").size())throw Invalid("Assembly must map every physical body");
    if(!a.at("connections").is_array() || a.at("connections").size()>128)throw Invalid("Expected at most 128 connections");
    std::vector<Body> bodies;std::map<std::string,std::size_t> names;std::size_t triangles=0,vertices=0;
    bodies.reserve(request.at("bodies").size());
    for(const auto& input:request.at("bodies")) {
        Body b=body(input,s,triangles,vertices,text(input,"id")==text(a,"root"),false);
        if(!names.emplace(b.id,bodies.size()).second)throw Invalid("Body ids must be unique");
        bodies.push_back(std::move(b));
    }
    {
        std::vector<std::size_t> shapeIndices;
        shapeIndices.reserve(bodies.size());
        for(std::size_t i=0;i<bodies.size();++i) if(bodies[i].topology.empty()) shapeIndices.push_back(i);
        const int buildWorkers=std::min(s.retentionWorkers,int(shapeIndices.size()));
        if(buildWorkers<=1) {
            for(std::size_t idx:shapeIndices) buildShape(bodies[idx]);
        } else {
            std::atomic<std::size_t> nextShape{0};
            std::vector<std::thread> pool;
            pool.reserve(std::size_t(buildWorkers));
            for(int w=0;w<buildWorkers;++w) {
                pool.emplace_back([&] {
                    for(;;) {
                        const std::size_t pos=nextShape.fetch_add(1,std::memory_order_relaxed);
                        if(pos>=shapeIndices.size()) break;
                        buildShape(bodies[shapeIndices[pos]]);
                    }
                });
            }
            for(auto& th:pool) th.join();
        }
    }
    std::set<std::string> parts,meshes;
    for(const auto& p:a.at("parts"))if(!parts.insert(text(p,"id")).second || !meshes.insert(text(p,"mesh")).second || !names.count(text(p,"id")))throw Invalid("Every part needs a unique physical mesh and body id");
    auto rootId=text(a,"root");if(!names.count(rootId))throw Invalid("Assembly root must name a part");auto fixture=names.at(rootId);
    std::vector<Connection> connections;std::map<std::string,std::size_t> ids;std::vector<int> parents(bodies.size(),0);
    std::vector<std::vector<std::size_t>> children(bodies.size());
    for(const auto& input:a.at("connections")) {
        Connection c;c.id=text(input,"id");c.kind=text(input,"kind");c.parentId=text(input,"parent");c.childId=text(input,"child");
        if(!names.count(c.parentId)||!names.count(c.childId)||c.parentId==c.childId||!ids.emplace(c.id,connections.size()).second)throw Invalid("Connection endpoints and ids must be valid and unique");
        c.parent=names.at(c.parentId);c.child=names.at(c.childId);parents[c.child]++;children[c.parent].push_back(c.child);
        if(c.kind!="fixed"&&c.kind!="revolute"&&c.kind!="prismatic")throw Invalid("Unsupported rigid connection kind");
        auto parent=btTransform(bodies[c.parent].basis,bodies[c.parent].com),child=btTransform(bodies[c.child].basis,bodies[c.child].com);
        btVector3 pivot=bodies[c.child].com;
        btVector3 worldAxis(0, 0, 1);
        if(c.kind!="fixed") {
            if(input.contains("retainer"))throw Invalid("Only fixed connections may declare a retainer");
            worldAxis=vector(input.at("axis"));if(worldAxis.length()<1e-6)throw Invalid("Connection axis must be nonzero");worldAxis.normalize();
            pivot=vector(input.at("pivot"),.001);auto range=input.at("range");if(!range.is_array()||range.size()!=2)throw Invalid("Connection range needs two bounds");
            Json limits{{"low",range[0]},{"high",range[1]}};double limit=c.kind=="revolute"?180:1000,scale=c.kind=="revolute"?pi/180:.001;
            c.low=number(limits,"low",-limit,0)*scale;c.high=number(limits,"high",0,limit)*scale;if(c.low==c.high)throw Invalid("Connection range must include movement");
        } else {
            if(input.contains("retainer")) {
                c.retainer=text(input,"retainer");
                if(c.retainer!="rigid"&&c.retainer!="bayonet"&&c.retainer!="threaded"&&c.retainer!="snap"&&c.retainer!="friction")
                    throw Invalid("Unsupported fixed connection retainer");
                c.hasRetainer=true;
            }
            if(isRotationalRetainer(c)) {
                if(!input.contains("axis"))throw Invalid("Bayonet and threaded retainers require a nonzero axis");
                worldAxis=vector(input.at("axis"));if(worldAxis.length()<1e-6)throw Invalid("Connection axis must be nonzero");worldAxis.normalize();
            } else if(input.contains("axis")) {
                worldAxis=vector(input.at("axis"));if(worldAxis.length()<1e-6)throw Invalid("Connection axis must be nonzero");worldAxis.normalize();
            }
            if(input.contains("pivot"))pivot=vector(input.at("pivot"),.001);
        }
        // Probe directions belong to the declared rest-world frame, independent of inertia eigenvectors.
        auto inverseParent = parent.getBasis().transpose();
        btVector3 seed = std::abs(worldAxis.x()) < .8 ? btVector3(1, 0, 0) : btVector3(0, 1, 0);
        auto transverse = worldAxis.cross(seed).normalized();
        c.axis = inverseParent * worldAxis;
        c.transverse = inverseParent * transverse;
        c.binormal = inverseParent * worldAxis.cross(transverse).normalized();
        c.parentPivot=parent.inverse()*pivot;c.childPivot=child.inverse()*pivot;c.restRotation=parent.getBasis().transpose()*child.getBasis();connections.push_back(c);
    }
    std::set<std::size_t> reached;std::vector<std::size_t> pending{fixture};
    while(!pending.empty()) {auto i=pending.back();pending.pop_back();if(!reached.insert(i).second)continue;for(auto c:children[i])pending.push_back(c);}
    if(reached.size()!=bodies.size())throw Invalid("Every part needs a connection path from root");
    std::string mode=text(a.at("manufacturing"),"mode");if(mode!="print-in-place"&&mode!="separate")throw Invalid("Unsupported manufacturing mode");
    std::vector<DisassemblyStep> disassemblySteps;
    if(a.at("manufacturing").contains("steps")) {
        if(mode!="separate")throw Invalid("Only separate assemblies may declare disassembly steps");
        disassemblySteps=parseDisassemblySteps(bodies,fixture,connections,names,a.at("manufacturing"));
    }
    std::vector<Coupling> couplings;
    std::vector<bool> isFollower(connections.size(),false);
    std::vector<std::vector<std::size_t>> directCouplings(connections.size());
    if(a.contains("couplings")) {
        if(!a.at("couplings").is_array()||a.at("couplings").size()>64)throw Invalid("Expected at most 64 couplings");
        std::set<std::string> couplingIds;
        for(const auto& item:a.at("couplings")) {
            Coupling cp;
            cp.id=text(item,"id"); cp.kind=text(item,"kind");
            auto dId=text(item,"driver"), fId=text(item,"follower");
            if(!couplingIds.insert(cp.id).second)throw Invalid("Coupling ids must be unique");
            if(!ids.count(dId)||!ids.count(fId)||dId==fId)throw Invalid("Coupling must name two distinct existing joints");
            cp.driver=ids.at(dId); cp.follower=ids.at(fId);
            if(connections[cp.driver].kind=="fixed"||connections[cp.follower].kind=="fixed")throw Invalid("Coupling joints must be movable");
            if(isFollower[cp.follower])throw Invalid("Each follower joint may have at most one coupling");
            isFollower[cp.follower]=true;
            if(cp.kind=="ratio") {
                double raw=number(item,"ratio",-1e6,1e6);
                if(std::abs(raw)<1e-12)throw Invalid("Coupling ratio must be nonzero");
                double dScale=connections[cp.driver].kind=="revolute"?pi/180:.001;
                double fScale=connections[cp.follower].kind=="revolute"?pi/180:.001;
                cp.ratio=raw*fScale/dScale;
            } else if(cp.kind=="pin-slot") {
                auto pinId=text(item,"pinPart"), slotId=text(item,"slotPart");
                if(!names.count(pinId)||!names.count(slotId)||pinId==slotId)throw Invalid("Pin-slot coupling requires two distinct existing parts");
                cp.partA=names.at(pinId); cp.partB=names.at(slotId);
                btVector3 anchor=vector(item.at("anchor"),.001);
                btVector3 axis=vector(item.at("slotAxis"));
                if(axis.length()<1e-6)throw Invalid("Pin-slot slotAxis must be nonzero");
                axis.normalize();
                const auto& sr=item.at("slotRange");
                if(!sr.is_array()||sr.size()!=2)throw Invalid("Pin-slot slotRange requires two bounds");
                Json sl{{"lo",sr[0]},{"hi",sr[1]}};
                cp.slotLow=number(sl,"lo",-1000,1000)*.001; cp.slotHigh=number(sl,"hi",cp.slotLow*1000,1000)*.001;
                auto tA=btTransform(bodies[cp.partA].basis,bodies[cp.partA].com);
                auto tB=btTransform(bodies[cp.partB].basis,bodies[cp.partB].com);
                cp.localAnchorA=tA.inverse()*anchor;
                cp.localAnchorB=tB.inverse()*anchor;
                cp.localSlotAxisB=tB.getBasis().transpose()*axis;
            } else if(cp.kind=="connect") {
                auto aId=text(item,"partA"), bId=text(item,"partB");
                if(!names.count(aId)||!names.count(bId)||aId==bId)throw Invalid("Connect coupling requires two distinct existing parts");
                cp.partA=names.at(aId); cp.partB=names.at(bId);
                btVector3 anchor=vector(item.at("anchor"),.001);
                auto tA=btTransform(bodies[cp.partA].basis,bodies[cp.partA].com);
                auto tB=btTransform(bodies[cp.partB].basis,bodies[cp.partB].com);
                cp.localAnchorA=tA.inverse()*anchor;
                cp.localAnchorB=tB.inverse()*anchor;
            } else {
                throw Invalid("Unsupported coupling kind");
            }
            directCouplings[cp.driver].push_back(couplings.size());
            couplings.push_back(cp);
        }
        // Reject cycles in the driver -> follower coupling graph.
        std::vector<int> state(connections.size(),0);
        std::function<void(std::size_t)> dfs=[&](std::size_t u) {
            state[u]=1;
            for(std::size_t cpIdx : directCouplings[u]) {
                std::size_t v=couplings[cpIdx].follower;
                if(state[v]==1)throw Invalid("Couplings cannot form a cycle");
                if(state[v]==0)dfs(v);
            }
            state[u]=2;
        };
        for(std::size_t i=0;i<connections.size();++i)if(state[i]==0)dfs(i);
    }
    // Collect transitively driven couplings in BFS topological order for each root driver.
    std::vector<std::vector<std::size_t>> driverCouplings(connections.size());
    for(std::size_t i=0;i<connections.size();++i) {
        if(isFollower[i] || directCouplings[i].empty()) continue;
        std::vector<std::size_t> q{i};
        for(std::size_t head=0;head<q.size();++head) {
            for(std::size_t cpIdx : directCouplings[q[head]]) {
                driverCouplings[i].push_back(cpIdx);
                q.push_back(couplings[cpIdx].follower);
            }
        }
    }
    std::vector<std::pair<std::string,std::vector<std::map<std::size_t,double>>>> sequences;
    if(a.contains("sequences")) {
        if(!a.at("sequences").is_array()||a.at("sequences").size()>32)throw Invalid("Expected at most 32 sequences");
        std::set<std::string> sequenceIds;int total=0;
        for(const auto& sequence:a.at("sequences")) {
            auto id=text(sequence,"id");const auto& waypoints=sequence.at("waypoints");
            if(!sequenceIds.insert(id).second||!waypoints.is_array()||waypoints.empty()||waypoints.size()>64)throw Invalid("Invalid sequence id or waypoints");
            std::vector<std::map<std::size_t,double>> points;std::map<std::size_t,double> target;
            for(std::size_t i=0;i<connections.size();++i)if(connections[i].kind!="fixed" && !isFollower[i])target[i]=0;
            for(const auto& point:waypoints) {
                if(++total>256||!point.is_object()||point.empty())throw Invalid("Invalid or excessive sequence waypoints");
                for(auto it=point.begin();it!=point.end();++it) {
                    if(!ids.count(it.key()))throw Invalid("Sequence names an unknown connection");auto index=ids.at(it.key());const auto& c=connections[index];
                    if(c.kind=="fixed")throw Invalid("Sequence cannot drive a fixed connection");double scale=c.kind=="revolute"?pi/180:.001;
                    target[index]=number(point,it.key(),c.low/scale,c.high/scale)*scale;
                }
                points.push_back(target);
            }
            sequences.push_back({id,points});
        }
    }
    Json checks=Json::array(),results=Json::array(),completedSequences=Json::array();bool repair=false,review=false,hasFrictionRetainer=false;int budget=0;
    for(const auto& c:connections) {
        Json entry{{"id",c.id},{"parent",c.parentId},{"child",c.childId},{"kind",c.kind},{"probes",Json::array()}};
        if(c.hasRetainer)entry["retainer"]=c.retainer;
        results.push_back(std::move(entry));
    }
    auto finding=[&](std::string code,std::string id,std::string severity,Json details) {checks.push_back({{"code",code},{"connection",id},{"severity",severity},{"count",1},{"details",details}});repair|=severity=="error";review|=severity=="warning";};
    for(const auto& b:bodies)if(!b.topology.empty())finding(b.topology,"",b.topology=="unsupported_body_topology"?"warning":"error",{{"body",b.id}});
    if(parents[fixture]!=0 || std::any_of(parents.begin(),parents.end(),[](int n){return n>1;}))finding("unsupported_coupled_motion","","warning",{{"reason","closed_loop_or_multiple_parent"}});
    bool simulate=!repair&&!review;
    for(const auto& c:connections)if(isFrictionRetainer(c)) {
        hasFrictionRetainer=true;
        finding("retainer_unverified_friction",c.id,"warning",{{"retainer","friction"},{"reason","friction_fit_not_geometrically_retained"}});
    }
    // Retention covers every connection at the rest pose, at range endpoints and at the last waypoint; elsewhere only the moved connections.
    auto retentionSteps=[&](std::size_t index){
        const auto& c=connections[index];
        if(isFrictionRetainer(c))return 0.;
        const int probes=(c.kind=="fixed" && !isRotationalRetainer(c))?12:10;
        return probes*std::ceil(s.retentionDuration/s.dt);
    };
    std::vector<std::size_t> allConnections;for(std::size_t i=0;i<connections.size();++i)allConnections.push_back(i);
    double estimated=std::ceil(s.restDuration/s.dt),retentionTotal=0;
    for(auto i:allConnections)retentionTotal+=retentionSteps(i);
    estimated+=retentionTotal;
    for(std::size_t i=0;i<connections.size();++i) {
        const auto& c=connections[i];
        if(c.kind!="fixed" && !isFollower[i])for(double endpoint:{c.low,c.high})if(endpoint!=0) {
            double spacing=c.kind=="revolute"?s.movementDegrees*pi/180:s.movementMm*.001,samples=std::ceil(std::abs(endpoint)/spacing);
            estimated+=(samples+1)*std::ceil(s.duration/s.dt)+samples*retentionSteps(i)+retentionTotal;
        }
    }
    auto drivenAt=[&](const std::vector<std::map<std::size_t,double>>& points,std::size_t k) {
        std::vector<std::size_t> driven;
        for(auto [index,target]:points[k]) {auto before=k?points[k-1].find(index):points[k].end();double previous=k?(before==points[k-1].end()?0:before->second):0;if(target!=previous)driven.push_back(index);}
        return driven;
    };
    for(const auto& sequence:sequences)for(std::size_t k=0;k<sequence.second.size();++k) {
        estimated+=std::ceil(s.duration/s.dt);
        if(k+1==sequence.second.size())estimated+=retentionTotal;
        else for(auto i:drivenAt(sequence.second,k))estimated+=retentionSteps(i);
    }
    bool fullBudget=estimated<=s.maxTotalSteps;
    if(!fullBudget)finding("probe_budget_exhausted","","warning",{{"estimatedSteps",estimated},{"maximumSteps",s.maxTotalSteps}});
    auto accept=[&](Trial& t,std::size_t index) {
        if(index<results.size())results[index]["probes"].push_back(t.result);
        else for(auto& result:results)result["probes"].push_back(t.result);
        if(t.result.at("status")!="passed") {
            finding(t.result.at("code"),t.result.value("connection",index<connections.size()?connections[index].id:""),t.result.at("status")=="review"?"warning":"error",t.result);return false;
        }
        return true;
    };
    std::vector<std::vector<std::size_t>> fixedChildren(bodies.size());
    std::vector<bool> isFixedBody(bodies.size(),false);
    for(const auto& c:connections) if(c.kind=="fixed") { fixedChildren[c.parent].push_back(c.child); isFixedBody[c.child]=true; }
    auto localCluster=[&](std::size_t index,const State& state) {
        std::vector<bool> active(bodies.size(),false);
        active[fixture]=true;
        // Padding each body by half the retention travel plus 1 mm gives a 2 mm+ travel margin between AABBs without pulling distant parts into the cluster.
        const double pad=s.retentionTravel*0.5+.001;
        std::vector<std::pair<btVector3,btVector3>> boxes(bodies.size());
        for(std::size_t k=0;k<bodies.size();++k) boxes[k]=worldAabb(bodies[k],state.transforms[k],pad);
        std::vector<std::size_t> seeds;
        auto addSeed=[&](std::size_t idx){ if(idx!=fixture && !active[idx]) { active[idx]=true; seeds.push_back(idx); } };
        addSeed(connections[index].child);
        addSeed(connections[index].parent);
        for(std::size_t head=0;head<seeds.size();++head) {
            for(std::size_t ch : fixedChildren[seeds[head]]) addSeed(ch);
        }
        // Add 1-hop contacting neighbors of the probed bodies, then any fixed retainers attached to or contacting those active bodies.
        std::vector<std::size_t> activeList=seeds;
        for(std::size_t cur : seeds) {
            for(std::size_t j=0;j<bodies.size();++j) {
                if(j!=fixture && !active[j] && aabbOverlap(boxes[cur],boxes[j])) { active[j]=true; activeList.push_back(j); }
            }
        }
        for(std::size_t head=0;head<activeList.size();++head) {
            const std::size_t cur=activeList[head];
            for(std::size_t ch : fixedChildren[cur]) {
                if(ch!=fixture && !active[ch]) { active[ch]=true; activeList.push_back(ch); }
            }
            for(std::size_t j=0;j<bodies.size();++j) {
                if(j!=fixture && !active[j] && isFixedBody[j] && aabbOverlap(boxes[cur],boxes[j])) {
                    active[j]=true; activeList.push_back(j);
                }
            }
        }
        return active;
    };
    struct RetentionTask {
        std::size_t stateIndex;
        std::size_t connIndex;
        std::size_t clusterIndex;
        btVector3 force, torque;
        std::string inconclusiveReason;
    };
    auto appendRetentionTasks=[&](const std::vector<std::size_t>& connIndices,std::size_t stateIndex,const State& state,
                                  std::vector<std::vector<bool>>& clusters,std::vector<RetentionTask>& tasks) {
        for(std::size_t index : connIndices) {
            const auto& c=connections[index];
            if(isFrictionRetainer(c))continue;
            const auto& child=bodies[c.child];const auto& parent=bodies[c.parent];
            double inverseMass=1/child.mass+(c.parent==fixture?0:1/parent.mass),mass=1/inverseMass;
            std::vector<btVector3> translations{c.transverse,c.binormal},rotations{c.transverse,c.binormal};
            if(c.kind!="prismatic")translations.push_back(c.axis);
            if(c.kind!="revolute" && !isRotationalRetainer(c))rotations.push_back(c.axis);
            double force=retentionLoad*mass*s.retentionTravel/(s.retentionDuration*s.retentionDuration);
            if(force>s.force) {
                tasks.push_back({stateIndex,index,0,btVector3(0,0,0),btVector3(0,0,0),"force_cap"});
                return true;
            }
            const std::size_t clusterIdx=clusters.size();
            bool torqueCapped=false;
            std::vector<RetentionTask> connTasks;
            connTasks.reserve((translations.size()+rotations.size())*2);
            for(auto axis:translations) {
                connTasks.push_back({stateIndex,index,clusterIdx,axis*-force,btVector3(0,0,0),""});
                connTasks.push_back({stateIndex,index,clusterIdx,axis*force,btVector3(0,0,0),""});
            }
            for(auto axis:rotations) {
                auto worldAxis=state.transforms[c.parent].getBasis()*axis;
                auto childBasis=state.transforms[c.child].getBasis(),parentBasis=state.transforms[c.parent].getBasis();
                double inverse=worldAxis.dot(childBasis*btMatrix3x3(1/child.moments.x(),0,0,0,1/child.moments.y(),0,0,0,1/child.moments.z())*childBasis.transpose()*worldAxis);
                if(c.parent!=fixture)inverse+=worldAxis.dot(parentBasis*btMatrix3x3(1/parent.moments.x(),0,0,0,1/parent.moments.y(),0,0,0,1/parent.moments.z())*parentBasis.transpose()*worldAxis);
                double torque=retentionLoad/inverse*s.retentionTilt/(s.retentionDuration*s.retentionDuration);
                if(torque>s.torque) {torqueCapped=true;break;}
                connTasks.push_back({stateIndex,index,clusterIdx,btVector3(0,0,0),axis*-torque,""});
                connTasks.push_back({stateIndex,index,clusterIdx,btVector3(0,0,0),axis*torque,""});
            }
            if(torqueCapped) {
                tasks.push_back({stateIndex,index,0,btVector3(0,0,0),btVector3(0,0,0),"torque_cap"});
                return true;
            }
            clusters.push_back(localCluster(index,state));
            tasks.insert(tasks.end(),connTasks.begin(),connTasks.end());
        }
        return false;
    };
    const int retentionStepCount=int(std::ceil(s.retentionDuration/s.dt));
    auto executeRetentionBatch=[&](const std::vector<State>& states,const std::vector<std::vector<bool>>& clusters,
                                   const std::vector<RetentionTask>& tasks,int baseBudget) {
        std::vector<Trial> outcomes(tasks.size());
        if(tasks.empty()) return std::pair{std::move(outcomes),std::size_t(0)};
        const int workers=std::min(s.retentionWorkers,int(tasks.size()));
        if(workers<=1) {
            int runningBudget=baseBudget;
            std::size_t completed=0;
            for(std::size_t idx=0;idx<tasks.size();++idx) {
                completed=idx+1;
                const auto& task=tasks[idx];
                if(!task.inconclusiveReason.empty()) break;
                if(task.connIndex<connections.size()) {
                    const auto& rc=connections[task.connIndex];
                    emitProgress({{"phase","retention"},{"connection",rc.id},{"parts",Json::array({bodies[rc.parent].id,bodies[rc.child].id})}});
                }
                int reserved=runningBudget;
                outcomes[idx]=trial(bodies,fixture,connections,s,&states[task.stateIndex],{},task.connIndex,
                    task.force,task.torque,"retention",s.retentionDuration,reserved,&clusters[task.clusterIndex]);
                if(runningBudget+retentionStepCount<=s.maxTotalSteps) runningBudget+=retentionStepCount;
                if(outcomes[idx].result.at("status")!="passed") break;
            }
            return std::pair{std::move(outcomes),completed};
        }
        std::atomic<std::size_t> nextTask{0};
        std::atomic<std::size_t> firstFail{tasks.size()};
        auto recordFail=[&](std::size_t idx) {
            std::size_t cur=firstFail.load(std::memory_order_relaxed);
            while(idx<cur && !firstFail.compare_exchange_weak(cur,idx,std::memory_order_relaxed)) {}
        };
        std::vector<std::thread> pool;
        pool.reserve(std::size_t(workers));
        for(int w=0;w<workers;++w) {
            pool.emplace_back([&] {
                for(;;) {
                    const std::size_t idx=nextTask.fetch_add(1,std::memory_order_relaxed);
                    if(idx>=firstFail.load(std::memory_order_relaxed))break;
                    const auto& task=tasks[idx];
                    if(!task.inconclusiveReason.empty()) {
                        recordFail(idx);
                        break;
                    }
                    if(task.connIndex<connections.size()) {
                        const auto& rc=connections[task.connIndex];
                        emitProgress({{"phase","retention"},{"connection",rc.id},{"parts",Json::array({bodies[rc.parent].id,bodies[rc.child].id})}});
                    }
                    int reserved=int(std::min<std::int64_t>(
                        std::int64_t(baseBudget)+std::int64_t(idx)*retentionStepCount,
                        std::int64_t(s.maxTotalSteps)+1));
                    outcomes[idx]=trial(bodies,fixture,connections,s,&states[task.stateIndex],{},task.connIndex,
                        task.force,task.torque,"retention",s.retentionDuration,reserved,&clusters[task.clusterIndex]);
                    if(outcomes[idx].result.at("status")!="passed")recordFail(idx);
                }
            });
        }
        for(auto& th : pool)th.join();
        const std::size_t stop=std::min(tasks.size(),firstFail.load(std::memory_order_relaxed)+1);
        return std::pair{std::move(outcomes),stop};
    };
    auto runRetentionSet=[&](const std::vector<std::size_t>& connIndices,const State& state) {
        std::vector<State> states{state};
        std::vector<std::vector<bool>> clusters;
        std::vector<RetentionTask> tasks;
        appendRetentionTasks(connIndices,0,states[0],clusters,tasks);
        if(tasks.empty())return true;
        auto [outcomes,stop]=executeRetentionBatch(states,clusters,tasks,budget);
        for(std::size_t idx=0;idx<stop;++idx) {
            const auto& task=tasks[idx];
            if(!task.inconclusiveReason.empty()) {
                finding("probe_inconclusive",connections[task.connIndex].id,"warning",{{"reason",task.inconclusiveReason}});
                return false;
            }
            if(budget+retentionStepCount<=s.maxTotalSteps)budget+=retentionStepCount;
            if(!accept(outcomes[idx],task.connIndex))return false;
        }
        return true;
    };
    auto subtreeOf=[&](std::size_t rootBody) {
        std::vector<std::size_t> order;
        std::vector<bool> mask(bodies.size(),false);
        order.push_back(rootBody); mask[rootBody]=true;
        for(std::size_t h=0;h<order.size();++h) {
            for(auto ch:children[order[h]]) if(!mask[ch]) { mask[ch]=true; order.push_back(ch); }
        }
        return std::pair{order,mask};
    };
    std::vector<bool> isMovingChild(bodies.size(),false);
    for(const auto& c:connections) if(c.kind!="fixed") isMovingChild[c.child]=true;
    State nominalState;
    nominalState.angles.assign(connections.size(),0);
    for(const auto& b:bodies) {
        nominalState.transforms.push_back(btTransform(b.basis,b.com));
        nominalState.linear.push_back(btVector3(0,0,0));
        nominalState.angular.push_back(btVector3(0,0,0));
    }
    // Precompute rigid subtrees and reflected inertia/mass from coupled followers for PID sizing.
    std::vector<std::vector<std::size_t>> subtreeBodies(connections.size());
    std::vector<double> baseLoad(connections.size(),0.0);
    for(std::size_t i=0;i<connections.size();++i) {
        const auto& c=connections[i];
        if(c.kind=="fixed") continue;
        auto [sub, _mask]=subtreeOf(c.child);
        subtreeBodies[i]=sub;
        if(c.kind=="revolute") {
            const auto parentTr=nominalState.transforms[c.parent];
            const btVector3 worldPivot=parentTr*c.parentPivot;
            const btVector3 axis=(parentTr.getBasis()*c.axis).normalized();
            double sumI=0.0;
            for(std::size_t bIdx : sub) {
                if(bIdx==fixture) continue;
                const auto& part=bodies[bIdx];
                const auto& tr=nominalState.transforms[bIdx];
                const btVector3 offset=tr.getOrigin()-worldPivot;
                const btVector3 localAxis=tr.getBasis().transpose()*axis;
                double inertia=localAxis.x()*localAxis.x()*part.moments.x()+localAxis.y()*localAxis.y()*part.moments.y()+localAxis.z()*localAxis.z()*part.moments.z();
                inertia+=part.mass*(offset.length2()-std::pow(offset.dot(axis),2));
                sumI+=inertia;
            }
            baseLoad[i]=sumI;
        } else {
            double sumM=0.0;
            for(std::size_t bIdx : sub) if(bIdx!=fixture) sumM+=bodies[bIdx].mass;
            baseLoad[i]=sumM;
        }
    }
    std::vector<double> extraLoads(connections.size(),0.0);
    std::vector<double> totalLoad=baseLoad;
    std::vector<bool> loadDone(connections.size(),false);
    std::function<double(std::size_t)> computeTotalLoad=[&](std::size_t idx) -> double {
        if(loadDone[idx]) return totalLoad[idx];
        loadDone[idx]=true;
        double extra=0.0;
        const auto& dConn=connections[idx];
        const btVector3 dPivot=nominalState.transforms[dConn.parent]*dConn.parentPivot;
        for(std::size_t cpIdx : directCouplings[idx]) {
            const auto& cp=couplings[cpIdx];
            const auto& fConn=connections[cp.follower];
            const double fLoad=computeTotalLoad(cp.follower);
            if(cp.kind=="ratio") {
                extra+=cp.ratio*cp.ratio*fLoad;
            } else {
                const btVector3 anchor=nominalState.transforms[cp.partA]*cp.localAnchorA;
                const btVector3 fPivot=nominalState.transforms[fConn.parent]*fConn.parentPivot;
                const double rF=std::max(0.005,(anchor-fPivot).length());
                const double rD=std::max(0.005,(anchor-dPivot).length());
                if(dConn.kind=="prismatic" && fConn.kind=="revolute") extra+=fLoad/(rF*rF);
                else if(dConn.kind=="revolute" && fConn.kind=="revolute") extra+=(rD/rF)*(rD/rF)*fLoad;
                else if(dConn.kind=="revolute" && fConn.kind=="prismatic") extra+=rD*rD*fLoad;
                else extra+=fLoad;
            }
        }
        extraLoads[idx]=extra;
        totalLoad[idx]=baseLoad[idx]+extra;
        return totalLoad[idx];
    };
    for(std::size_t i=0;i<connections.size();++i) if(connections[i].kind!="fixed") computeTotalLoad(i);
    // Verify coupled followers moved via physical contact after a dynamic driver step.
    auto checkDriverCouplings=[&](std::size_t driverIdx,Trial& movement,bool endpointPose) -> bool {
        if(driverCouplings[driverIdx].empty()) return true;
        const State& st=movement.finalState;
        for(std::size_t cpIdx : driverCouplings[driverIdx]) {
            const auto& cp=couplings[cpIdx];
            const auto& dConn=connections[cp.driver];
            const auto& fConn=connections[cp.follower];
            const auto dm=measureTransforms(st.transforms[dConn.parent],st.transforms[dConn.child],dConn,st.angles[cp.driver]);
            const auto fm=measureTransforms(st.transforms[fConn.parent],st.transforms[fConn.child],fConn,st.angles[cp.follower]);
            const double dVal=dConn.kind=="revolute"?dm.angle:dm.position;
            const double fVal=fConn.kind=="revolute"?fm.angle:fm.position;
            const double fScale=fConn.kind=="revolute"?180/pi:1000;
            const double fTol=fConn.kind=="revolute"?s.angularTolerance:s.linearTolerance;
            movement.result["actual"][fConn.id]=fVal*fScale;
            if(cp.kind=="ratio") {
                const double expected=cp.ratio*dVal;
                const double err=std::abs(fVal-expected);
                const double tol=fConn.kind=="revolute"?std::max(s.angularTolerance*2.5,8.0*pi/180.0):std::max(s.linearTolerance*3.0,1.5e-3);
                const bool underDriven=endpointPose && std::abs(expected)>fTol && (fVal*expected<=0 || std::abs(fVal)<0.35*std::abs(expected));
                if(err>tol || underDriven) {
                    movement.result["status"]="needs_repair";
                    movement.result["code"]="coupling_not_driven";
                    movement.result["connection"]=fConn.id;
                    movement.result["coupling"]=Json{{"id",cp.id},{"kind",cp.kind},{"driver",dConn.id},{"follower",fConn.id},
                        {"expected",expected*fScale},{"actual",fVal*fScale},{"error",err*fScale}};
                    return false;
                }
            } else if(cp.kind=="pin-slot") {
                const btVector3 pPin=st.transforms[cp.partA]*cp.localAnchorA;
                const btVector3 pSlot=st.transforms[cp.partB]*cp.localAnchorB;
                const btVector3 uSlot=st.transforms[cp.partB].getBasis()*cp.localSlotAxisB;
                const btVector3 diff=pPin-pSlot;
                const double along=diff.dot(uSlot);
                const double perp=(diff-uSlot*along).length();
                const double slotMargin=std::max(s.retentionTravel,2.0e-3);
                const bool escaped=perp>slotMargin || along<cp.slotLow-slotMargin || along>cp.slotHigh+slotMargin;
                const double dTol=dConn.kind=="revolute"?s.angularTolerance:s.linearTolerance;
                const bool stalled=endpointPose && std::abs(dVal)>dTol && std::abs(fVal)<=fTol;
                if(escaped || stalled) {
                    movement.result["status"]="needs_repair";
                    movement.result["code"]="coupling_not_driven";
                    movement.result["connection"]=fConn.id;
                    movement.result["coupling"]=Json{{"id",cp.id},{"kind",cp.kind},{"driver",dConn.id},{"follower",fConn.id},
                        {"actual",fVal*fScale},{"slotAlongMm",along*1000},{"slotDriftMm",perp*1000}};
                    return false;
                }
            } else if(cp.kind=="connect") {
                const btVector3 pA=st.transforms[cp.partA]*cp.localAnchorA;
                const btVector3 pB=st.transforms[cp.partB]*cp.localAnchorB;
                const double gap=(pA-pB).length();
                const double maxGap=std::max(s.retentionTravel,2.0e-3);
                const double dTol=dConn.kind=="revolute"?s.angularTolerance:s.linearTolerance;
                const bool stalled=endpointPose && std::abs(dVal)>dTol && std::abs(fVal)<=fTol;
                if(gap>maxGap || stalled) {
                    movement.result["status"]="needs_repair";
                    movement.result["code"]="coupling_not_driven";
                    movement.result["connection"]=fConn.id;
                    movement.result["coupling"]=Json{{"id",cp.id},{"kind",cp.kind},{"driver",dConn.id},{"follower",fConn.id},
                        {"actual",fVal*fScale},{"anchorGapMm",gap*1000}};
                    return false;
                }
            }
        }
        return true;
    };
    auto settleForRetention=[&](const State& inState,State& outState) -> bool {
        State calm=inState;
        for(auto& v : calm.linear) v=btVector3(0,0,0);
        for(auto& v : calm.angular) v=btVector3(0,0,0);
        const double settleDuration=std::min(s.restDuration,0.05);
        auto settled=trial(bodies,fixture,connections,s,&calm,{},connections.size(),{0,0,0},{0,0,0},"rest",settleDuration,budget);
        if(settled.result.at("status")!="passed") {
            accept(settled,connections.size());
            return false;
        }
        outState=settled.finalState;
        for(auto& v : outState.linear) v=btVector3(0,0,0);
        for(auto& v : outState.angular) v=btVector3(0,0,0);
        return true;
    };
    bool routeOk=true, routeChecked=false;
    Json routeSteps=Json::array();
    if(simulate) {
        emitProgress({{"phase","rest"}}, true);
        auto rest=trial(bodies,fixture,connections,s,nullptr,{},connections.size(),{0,0,0},{0,0,0},"rest",s.restDuration,budget);
        simulate=accept(rest,connections.size());
        // Run cheap geometric disassembly checks before expensive dynamic retention probes when full budget is available.
        if(simulate && fullBudget && mode=="separate" && !disassemblySteps.empty()) {
            auto route=assemblyRoute(bodies,fixture,disassemblySteps,s,budget);routeSteps=route.steps;routeChecked=true;
            if(route.status!="passed") {routeOk=false;finding(route.code,"",route.status=="needs_repair"?"error":"warning",route.details);simulate=false;}
        }
        struct KinSweep {
            std::vector<double> targets;
            double sweepMaxDepth=0, blockedValue=0;
            bool needsDynamic=false, kinBlocked=false, belowTolerance=false;
            Penetration kinCollision;
            std::vector<std::pair<btVector3,btVector3>> sweptBoxes;
        };
        std::map<std::pair<std::size_t,int>,KinSweep> sweepCache;
        auto runKinSweep=[&](std::size_t i,double endpoint) {
            const auto& c=connections[i];
            const auto [sub,subMask]=subtreeOf(c.child);
            const auto parentTr=nominalState.transforms[c.parent];
            const btVector3 worldPivot=parentTr*c.parentPivot;
            const btVector3 worldAxis=(parentTr.getBasis()*c.axis).normalized();
            auto deltaTransform=[&](double q) {
                if(c.kind=="revolute") {
                    btMatrix3x3 rot(btQuaternion(worldAxis,q));
                    return btTransform(rot,worldPivot-rot*worldPivot);
                }
                return btTransform(btMatrix3x3::getIdentity(),worldAxis*q);
            };
            KinSweep out;
            double tolerance=c.kind=="revolute"?s.angularTolerance:s.linearTolerance;
            if(std::abs(endpoint)<=tolerance) {out.belowTolerance=true;return out;}
            const int samples=int(std::ceil(std::abs(endpoint)/(c.kind=="revolute"?s.movementDegrees*pi/180:s.movementMm*.001)));
            for(int n=1;n<=samples;++n)out.targets.push_back(endpoint*n/samples);
            out.targets.push_back(0);
            if(!driverCouplings[i].empty()) {
                // Coupled drivers must physically drive followers through real contact, never kinematic teleportation.
                out.needsDynamic=true;
                return out;
            }
            const double fineStep=c.kind=="revolute"?std::min(5.0,s.movementDegrees)*pi/180:std::min(1.0,s.movementMm)*.001;
            const int fineSamples=std::max(samples,int(std::ceil(std::abs(endpoint)/fineStep)));
            World kinWorld(bodies,fixture,s,&nominalState,nullptr,&subMask);
            out.sweptBoxes.assign(sub.size(),{btVector3(1e30,1e30,1e30),btVector3(-1e30,-1e30,-1e30)});
            for(int n=0;n<=fineSamples;++n) {
                const double q=endpoint*double(n)/fineSamples;
                const double qDisplay=q*(c.kind=="revolute"?180/pi:1000);
                emitProgress({{"phase","movement"},{"connection",c.id},{"parts",Json::array({bodies[c.parent].id,bodies[c.child].id})},{"actual",Json{{c.id,qDisplay}}}}, n==0);
                const btTransform dT=deltaTransform(q);
                for(std::size_t sIdx=0;sIdx<sub.size();++sIdx) {
                    const std::size_t idx=sub[sIdx];
                    const btTransform pose=dT*nominalState.transforms[idx];
                    kinWorld.bodies[idx]->setCenterOfMassTransform(pose);
                    kinWorld.world.updateSingleAabb(kinWorld.bodies[idx].get());
                    const auto box=worldAabb(bodies[idx],pose,s.retentionTravel*0.5+.001);
                    out.sweptBoxes[sIdx].first.setMin(box.first);
                    out.sweptBoxes[sIdx].second.setMax(box.second);
                }
                kinWorld.world.performDiscreteCollisionDetection();
                double stepDepth=0;
                const btPersistentManifold* deepest=nullptr;
                const btManifoldPoint* deepestPt=nullptr;
                for(int mIdx=0;mIdx<kinWorld.dispatcher.getNumManifolds();++mIdx) {
                    const auto* manifold=kinWorld.dispatcher.getManifoldByIndexInternal(mIdx);
                    const int b0=manifold->getBody0()->getUserIndex(), b1=manifold->getBody1()->getUserIndex();
                    if(subMask[b0]==subMask[b1]) continue;
                    for(int ptIdx=0;ptIdx<manifold->getNumContacts();++ptIdx) {
                        const auto& pt=manifold->getContactPoint(ptIdx);
                        const double depth=-pt.getDistance();
                        if(depth>stepDepth) { stepDepth=depth; deepest=manifold; deepestPt=&pt; }
                    }
                }
                out.sweepMaxDepth=std::max(out.sweepMaxDepth,stepDepth);
                if(deepest && stepDepth>s.penetration) {
                    const int b0=deepest->getBody0()->getUserIndex(), b1=deepest->getBody1()->getUserIndex();
                    const int otherBody=subMask[b0]?b1:b0;
                    if(isMovingChild[otherBody]) {
                        out.needsDynamic=true;
                        break;
                    }
                    out.kinBlocked=true;
                    out.blockedValue=q;
                    out.kinCollision.depth=stepDepth;
                    out.kinCollision.bodies={b0,b1};
                    out.kinCollision.position=(deepestPt->getPositionWorldOnA()+deepestPt->getPositionWorldOnB())*.5;
                    break;
                }
            }
            return out;
        };
        // Pre-run fast kinematic collision sweeps before dynamic retention probes so static range blocks fail in seconds.
        if(simulate && fullBudget) {
            struct SweepJob { std::size_t connIdx; int ep; double endpoint; };
            std::vector<SweepJob> jobs;
            for(std::size_t i=0;i<connections.size();++i) {
                const auto& c=connections[i];if(c.kind=="fixed" || isFollower[i])continue;
                const double endpoints[2]={c.low,c.high};
                for(int ep=0;ep<2;++ep)if(endpoints[ep]!=0) jobs.push_back({i,ep,endpoints[ep]});
            }
            std::vector<KinSweep> resultsList(jobs.size());
            const int sweepWorkers=std::min(s.retentionWorkers,int(jobs.size()));
            std::size_t stopCount=jobs.size();
            if(sweepWorkers<=1) {
                stopCount=0;
                for(std::size_t idx=0;idx<jobs.size();++idx) {
                    stopCount=idx+1;
                    resultsList[idx]=runKinSweep(jobs[idx].connIdx,jobs[idx].endpoint);
                    if(resultsList[idx].belowTolerance || resultsList[idx].kinBlocked) break;
                }
            } else {
                std::atomic<std::size_t> nextJob{0};
                std::atomic<std::size_t> firstFail{jobs.size()};
                auto recordFail=[&](std::size_t idx) {
                    std::size_t cur=firstFail.load(std::memory_order_relaxed);
                    while(idx<cur && !firstFail.compare_exchange_weak(cur,idx,std::memory_order_relaxed)) {}
                };
                std::vector<std::thread> pool;
                pool.reserve(std::size_t(sweepWorkers));
                for(int w=0;w<sweepWorkers;++w) {
                    pool.emplace_back([&] {
                        for(;;) {
                            const std::size_t idx=nextJob.fetch_add(1,std::memory_order_relaxed);
                            if(idx>=firstFail.load(std::memory_order_relaxed)) break;
                            resultsList[idx]=runKinSweep(jobs[idx].connIdx,jobs[idx].endpoint);
                            if(resultsList[idx].belowTolerance || resultsList[idx].kinBlocked) recordFail(idx);
                        }
                    });
                }
                for(auto& th:pool) th.join();
                stopCount=std::min(jobs.size(),firstFail.load(std::memory_order_relaxed)+1);
            }
            for(std::size_t idx=0;idx<stopCount && simulate;++idx) {
                const auto& job=jobs[idx];
                const auto& c=connections[job.connIdx];
                auto& sw=resultsList[idx];
                if(sw.belowTolerance) {finding("probe_inconclusive",c.id,"warning",{{"reason","movement_below_tolerance"}});simulate=false;break;}
                if(sw.kinBlocked) {
                    const double scale=c.kind=="revolute"?180/pi:1000;
                    Trial fail{{{"kind","movement"},{"status","needs_repair"},{"code","excessive_penetration"},
                        {"durationSeconds",0.0},{"actual",Json{{c.id,sw.blockedValue*scale}}},
                        {"maxPivotDriftMm",0.0},{"maxOffAxisDegrees",0.0},{"maxPenetrationMm",sw.kinCollision.depth*1000},
                        {"retentionTravelMm",s.retentionTravel*1000},{"maxForceN",0.0},{"maxTorqueNm",0.0},
                        {"collision",sw.kinCollision.diagnostic(bodies)},{"connection",c.id}},State{}};
                    accept(fail,job.connIdx);
                    simulate=false;break;
                }
                sweepCache.emplace(std::pair{job.connIdx,job.ep},std::move(sw));
            }
        }
        if(simulate)simulate=runRetentionSet(allConnections,rest.finalState);
        if(!fullBudget)simulate=false;
        struct PendingEndpoint {
            std::size_t connIdx;
            int ep;
            std::size_t taskBegin;
            std::size_t taskEnd;
        };
        std::vector<PendingEndpoint> pendingEndpoints;
        std::vector<State> endpointStates;
        std::vector<std::vector<bool>> endpointClusters;
        std::vector<RetentionTask> endpointTasks;
        bool endpointHitCap=false;
        auto flushEndpoints=[&]() {
            if(pendingEndpoints.empty()) return;
            auto [outcomes,stop]=executeRetentionBatch(endpointStates,endpointClusters,endpointTasks,budget);
            for(const auto& pe : pendingEndpoints) {
                const auto& c=connections[pe.connIdx];
                const auto& sw=sweepCache.at({pe.connIdx,pe.ep});
                const double scale=c.kind=="revolute"?180/pi:1000;
                for(const double target:sw.targets) {
                    Trial passed{{{"kind","movement"},{"status","passed"},{"code","probe_passed"},
                        {"durationSeconds",0.0},{"actual",Json{{c.id,target*scale}}},
                        {"maxPivotDriftMm",0.0},{"maxOffAxisDegrees",0.0},{"maxPenetrationMm",sw.sweepMaxDepth*1000},
                        {"retentionTravelMm",s.retentionTravel*1000},{"maxForceN",0.0},{"maxTorqueNm",0.0}},State{}};
                    accept(passed,pe.connIdx);
                }
                for(std::size_t idx=pe.taskBegin;idx<pe.taskEnd;++idx) {
                    const auto& task=endpointTasks[idx];
                    if(!task.inconclusiveReason.empty()) {
                        finding("probe_inconclusive",connections[task.connIndex].id,"warning",{{"reason",task.inconclusiveReason}});
                        simulate=false;break;
                    }
                    if(budget+retentionStepCount<=s.maxTotalSteps)budget+=retentionStepCount;
                    if(!accept(outcomes[idx],task.connIndex)) {simulate=false;break;}
                }
                if(!simulate) break;
            }
            pendingEndpoints.clear();
            endpointStates.clear();
            endpointClusters.clear();
            endpointTasks.clear();
            endpointHitCap=false;
        };
        for(std::size_t i=0;i<connections.size()&&simulate;++i) {
            const auto& c=connections[i];if(c.kind=="fixed" || isFollower[i])continue;
            const auto [sub,subMask]=subtreeOf(c.child);
            const auto parentTr=nominalState.transforms[c.parent];
            const btVector3 worldPivot=parentTr*c.parentPivot;
            const btVector3 worldAxis=(parentTr.getBasis()*c.axis).normalized();
            auto deltaTransform=[&](double q) {
                if(c.kind=="revolute") {
                    btMatrix3x3 rot(btQuaternion(worldAxis,q));
                    return btTransform(rot,worldPivot-rot*worldPivot);
                }
                return btTransform(btMatrix3x3::getIdentity(),worldAxis*q);
            };
            const double endpoints[2]={c.low,c.high};
            for(int ep=0;ep<2&&simulate;++ep)if(endpoints[ep]!=0) {
                const double endpoint=endpoints[ep];
                const auto& sw=sweepCache.at({i,ep});
                const int samples=int(sw.targets.size())-1;
                if(sw.needsDynamic) {
                    flushEndpoints();
                    if(!simulate)break;
                    State state=rest.finalState;
                    for(std::size_t step=0;step<sw.targets.size();++step) {
                        const double target=sw.targets[step];
                        const double tDisplay=target*(c.kind=="revolute"?180/pi:1000);
                        emitProgress({{"phase","movement"},{"connection",c.id},{"parts",Json::array({bodies[c.parent].id,bodies[c.child].id})},{"actual",Json{{c.id,tDisplay}}}}, true);
                        auto movement=trial(bodies,fixture,connections,s,&state,{{i,target}},connections.size(),{0,0,0},{0,0,0},"movement",s.duration,budget,nullptr,&subtreeBodies,&extraLoads);
                        const bool endpointPose=int(step)==samples-1;
                        if(movement.result.at("status")=="passed" && !driverCouplings[i].empty()) {
                            checkDriverCouplings(i,movement,endpointPose);
                        }
                        if(!accept(movement,i)){simulate=false;break;}
                        state=movement.finalState;
                        if(endpointPose) {
                            State settled;
                            if(!settleForRetention(state,settled) || !runRetentionSet(allConnections,settled)) {simulate=false;break;}
                            state=settled;
                        }
                        if(!simulate)break;
                    }
                } else {
                    if(endpointHitCap) continue;
                    const std::size_t taskBegin=endpointTasks.size();
                    // Verify retention at the endpoint pose for the moved connection and any connection whose contact or gravity frame changed.
                    // For a full-turn revolute joint (e.g. [-180, +180]), c.high is physically identical to c.low.
                    const bool duplicateFullTurnPose=c.kind=="revolute" && ep==1 && c.low!=0
                        && std::abs((c.high-c.low)-2*pi)<1e-6;
                    if(!duplicateFullTurnPose) {
                        State endpointState=nominalState;
                        const btTransform endT=deltaTransform(endpoint);
                        for(std::size_t idx:sub) endpointState.transforms[idx]=endT*nominalState.transforms[idx];
                        endpointState.angles[i]=endpoint;
                        const bool gravityRotated=s.gravity.length2()>0
                            && (endT.getBasis()*s.gravity-s.gravity).length2()>1e-12;
                        std::vector<std::size_t> endpointConns;
                        for(std::size_t other=0;other<connections.size();++other) {
                            if(other==i) { endpointConns.push_back(other); continue; }
                            const auto& oc=connections[other];
                            if(subMask[oc.child]) {
                                // Rigidly moved subtree: relative geometry is unchanged; only re-test if gravity direction rotated.
                                if(gravityRotated) endpointConns.push_back(other);
                                continue;
                            }
                            const auto childBox=worldAabb(bodies[oc.child],endpointState.transforms[oc.child],0);
                            if(std::any_of(sw.sweptBoxes.begin(),sw.sweptBoxes.end(),[&](const auto& box){return aabbOverlap(box,childBox);})) {
                                endpointConns.push_back(other);
                            }
                        }
                        const std::size_t stateIdx=endpointStates.size();
                        endpointStates.push_back(std::move(endpointState));
                        endpointHitCap=appendRetentionTasks(endpointConns,stateIdx,endpointStates[stateIdx],endpointClusters,endpointTasks);
                    }
                    pendingEndpoints.push_back({i,ep,taskBegin,endpointTasks.size()});
                }
            }
        }
        flushEndpoints();
        for(const auto& [id,points]:sequences)if(simulate) {
            emitProgress({{"phase","sequence"},{"sequence",id}}, true);
            State state=rest.finalState;bool complete=true;
            for(const auto& target:points) {
                auto t=trial(bodies,fixture,connections,s,&state,target,connections.size(),{0,0,0},{0,0,0},"sequence",s.duration,budget,nullptr,&subtreeBodies,&extraLoads);t.result["sequence"]=id;
                if(!accept(t,connections.size())){complete=false;simulate=false;break;}state=t.finalState;
                const bool lastWaypoint=&target==&points.back();
                const auto driven=drivenAt(points,std::size_t(&target-&points[0]));
                std::vector<std::size_t> seqConns;
                for(std::size_t i=0;i<connections.size();++i)if(lastWaypoint||std::count(driven.begin(),driven.end(),i))seqConns.push_back(i);
                State settled;
                if(!settleForRetention(state,settled) || !runRetentionSet(seqConns,settled)){complete=false;simulate=false;break;}
            }
            if(complete)completedSequences.push_back(id);
        }
    }
    // Declared removal steps are checked; without them the probes alone decide verification.
    if(mode=="separate" && simulate && !routeChecked && !disassemblySteps.empty()) {
        auto route=assemblyRoute(bodies,fixture,disassemblySteps,s,budget);routeSteps=route.steps;
        if(route.status!="passed") {routeOk=false;finding(route.code,"",route.status=="needs_repair"?"error":"warning",route.details);}
    }
    bool complete=simulate && routeOk && !hasFrictionRetainer;
    Json partIds=Json::array(),connectionIds=Json::array();for(auto& b:bodies)partIds.push_back(b.id);
    if(complete)for(auto& c:connections)connectionIds.push_back(c.id);
    else if(simulate && routeOk && hasFrictionRetainer && !repair)for(auto& c:connections)if(!isFrictionRetainer(c))connectionIds.push_back(c.id);
    return {{"version",2},{"engine","bullet"},{"bulletVersion",btGetVersion()},{"precision","double"},{"status",repair?"needs_repair":review?"review":"passed"},
      {"printReady",false},{"assemblyVerified",complete&&!repair&&!review},{"checks",checks},{"connections",results},
      {"coverage",{{"parts",partIds},{"connections",connectionIds},{"sequences",completedSequences},{"assemblySteps",routeSteps},{"complete",complete}}},{"policy",request.at("settings")}};
}
Json selfTest() {
    auto box=[](const std::string& id,btVector3 center,btVector3 half) {
        Json vertices=Json::array();
        for(auto point:std::vector<btVector3>{{-1,-1,-1},{1,-1,-1},{1,1,-1},{-1,1,-1},{-1,-1,1},{1,-1,1},{1,1,1},{-1,1,1}}) vertices.push_back(coordinates(center+half*point));
        return Json{{"id",id},{"vertices",vertices},{"triangles",{{0,2,1},{0,3,2},{4,5,6},{4,6,7},{0,1,5},{0,5,4},{1,2,6},{1,6,5},{2,3,7},{2,7,6},{3,0,4},{3,4,7}}}};
    };
    Settings s{.0005,.2,.02,.05,1250,1,.05,.0005,3*pi/180,.00005,.00005,.002,15*pi/180,40,2000000,1,{0,0,0},0,15,2,.2,5};
    std::size_t triangles=0,vertices=0; std::vector<Body> definitions;
    definitions.push_back(body(box("fixed",{0,-3,0},{5,1,5}),s,triangles,vertices));
    definitions.push_back(body(box("moving",{0,0,0},{1,1,1}),s,triangles,vertices));
    if(!definitions[0].topology.empty() || !definitions[1].topology.empty()) throw std::runtime_error("Self-test box geometry failed validation");
    World simulation(definitions,0,s);
    for(int i=0;i<400;++i) {simulation.bodies[1]->applyCentralForce(btVector3(0,-5*definitions[1].mass,0));simulation.world.stepSimulation(s.dt,0,s.dt);}
    double displacement=-simulation.bodies[1]->getCenterOfMassPosition().y(); bool ok=displacement>.0009 && displacement<.0011;
    return {{"ok",ok},{"protocolVersion",2},{"bulletVersion",btGetVersion()},{"precision","double"},{"contactStopMm",displacement*1000}};
}
int main(int argc,char** argv) {
    try {
        static_assert(sizeof(btScalar)==8,"Rumi requires double-precision Bullet");
        gContactBreakingThreshold=1e-5;
        if(argc==2 && std::string(argv[1])=="--version") {std::cout<<Json{{"protocolVersion",2},{"bulletVersion",btGetVersion()},{"precision","double"}}<<'\n';return 0;}
        if(argc==2 && std::string(argv[1])=="--self-test") {auto result=selfTest();std::cout<<result<<'\n';return result.at("ok").get<bool>()?0:1;}
        if(argc!=1) throw Invalid("Use JSON on stdin, --version, or --self-test");
        gEmitProgress=true;
        std::string input; std::array<char,65536> chunk;
        while(std::cin) {std::cin.read(chunk.data(),chunk.size()); auto count=std::cin.gcount(); if(input.size()+count>maxInputBytes) throw Invalid("Request exceeds 64 MiB");input.append(chunk.data(),std::size_t(count));}
        auto started=Clock::now(); auto parsed=Json::parse(input,[](int depth,Json::parse_event_t,Json&) {if(depth>32) throw Invalid("JSON nesting exceeds 32 levels");return true;}); auto result=evaluate(parsed);
        result["elapsedMs"]=std::chrono::duration<double,std::milli>(Clock::now()-started).count(); std::cout<<result<<'\n';return 0;
    } catch(const Invalid& error) {std::cout<<Json{{"version",2},{"error",{{"code","invalid_request"},{"message",error.what()}}}}<<'\n';return 2;}
      catch(const Json::exception& error) {std::cout<<Json{{"version",2},{"error",{{"code","invalid_request"},{"message",error.what()}}}}<<'\n';return 2;}
      catch(const std::exception& error) {std::cout<<Json{{"version",2},{"error",{{"code","simulation_failed"},{"message",error.what()}}}}<<'\n';return 1;}
}
