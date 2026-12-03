import {
  JointRegistryContext,
  KhrCollider,
  KhrValidationError,
  claimBundleMount,
  releaseBundleMount,
  type JointRuntime,
  type KhrAssetBundle,
  type KhrBodySpec,
  type KhrJointSpec,
} from "@khr3/core";
import { useFrame } from "@react-three/fiber";
import { RigidBody, type RapierCollider, type RapierRigidBody } from "@react-three/rapier";
import { useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, type Ref, type RefObject } from "react";
import * as THREE from "three";
import { withExcludeCharacterRay, type BodySocketId } from "./index.js";
import type { KhrBodyHandle } from "./KhrBody.js";

export interface HeldItemHandle {
  readonly socket: BodySocketId;
  readonly rigidBody: RapierRigidBody | null;
  setRoleTarget(role: string, target: number): number;
  setJointTarget(nodeName: string, target: number): number;
  getRoleValue(role: string): number;
}

export interface HeldItemProps {
  readonly ref?: Ref<HeldItemHandle>;
  readonly bundle: KhrAssetBundle;
  readonly socket: BodySocketId;
  readonly bodyRef?: RefObject<KhrBodyHandle | null>;
  readonly parentSocketObject?: THREE.Object3D | null;
  readonly userData?: Record<string, unknown>;
}

interface HeldJointEntry extends JointRuntime {
  restPosition: THREE.Vector3;
  restQuaternion: THREE.Quaternion;
  q: number;
  v: number;
  inertia: number;
  limitStiffness: number | null;
  limitDamping: number;
}

const _axis = new THREE.Vector3();
const _com = new THREE.Vector3();
const _invQ = new THREE.Quaternion();
const _worldPos = new THREE.Vector3();
const _worldQuat = new THREE.Quaternion();
const _stepQuat = new THREE.Quaternion();
const _invScene = new THREE.Matrix4();
const _colliderPose = new THREE.Matrix4();
const _colliderPos = new THREE.Vector3();
const _colliderQuat = new THREE.Quaternion();
const _colliderScale = new THREE.Vector3();

function effectiveInertia(body: KhrBodySpec, joint: KhrJointSpec): number {
  if (joint.kind === "fixed") return 1;
  if (joint.kind === "prismatic") return body.mass > 0 ? body.mass : 1;
  _axis.fromArray(joint.axis).normalize();
  _invQ.fromArray(body.inertiaOrientation).invert();
  const ap = _axis.clone().applyQuaternion(_invQ);
  const [ix, iy, iz] = body.inertiaDiagonal;
  const iCom = ix * ap.x * ap.x + iy * ap.y * ap.y + iz * ap.z * ap.z;
  _com.fromArray(body.centerOfMass);
  const along = _com.dot(_axis);
  const total = iCom + body.mass * (_com.lengthSq() - along * along);
  return total > 0 ? total : 1;
}

function clampAndAssignTarget(rt: HeldJointEntry, target: number): number {
  if (!rt.drive || rt.drive.stiffness === undefined) {
    throw new KhrValidationError(`Joint "${rt.nodeName}" has no authored drive stiffness; cannot set a position target`);
  }
  const clamped = rt.limits ? Math.max(rt.limits[0], Math.min(rt.limits[1], target)) : target;
  rt.positionTarget = clamped;
  return clamped;
}

export function HeldItem({ ref, bundle, socket, bodyRef, parentSocketObject, userData }: HeldItemProps) {
  const registry = useContext(JointRegistryContext);
  const rbRef = useRef<RapierRigidBody | null>(null);
  const fallbackSocketRef = useRef<THREE.Group | null>(null);
  const runtimesRef = useRef<Map<string, HeldJointEntry>>(new Map());
  const mergedUserData = useMemo(() => withExcludeCharacterRay(userData), [userData]);

  const colliderEntries = useMemo(() => {
    const entries: Array<{
      key: string;
      body: KhrBodySpec;
      spec: KhrBodySpec["colliders"][number];
      position: [number, number, number];
      quaternion: [number, number, number, number];
      localMatrix: THREE.Matrix4;
      ref: { current: RapierCollider | null };
    }> = [];
    const bodyMatrix = new THREE.Matrix4();
    const colMatrix = new THREE.Matrix4();
    const composed = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scl = new THREE.Vector3();
    const one = new THREE.Vector3(1, 1, 1);
    for (const b of bundle.bodies) {
      bodyMatrix.compose(
        new THREE.Vector3().fromArray(b.localPosition),
        new THREE.Quaternion().fromArray(b.localQuaternion),
        one,
      );
      for (let k = 0; k < b.colliders.length; k++) {
        const c = b.colliders[k];
        colMatrix.compose(
          new THREE.Vector3().fromArray(c.localPosition),
          new THREE.Quaternion().fromArray(c.localQuaternion),
          one,
        );
        composed.multiplyMatrices(bodyMatrix, colMatrix).decompose(pos, quat, scl);
        entries.push({
          key: `${b.nodeName}:${k}`,
          body: b,
          spec: c,
          position: [pos.x, pos.y, pos.z],
          quaternion: [quat.x, quat.y, quat.z, quat.w],
          localMatrix: colMatrix.clone(),
          ref: { current: null },
        });
      }
    }
    return entries;
  }, [bundle]);

  useLayoutEffect(() => {
    claimBundleMount(bundle, "HeldItem");
    const savedPos = bundle.scene.position.clone();
    const savedQuat = bundle.scene.quaternion.clone();
    const savedParent = bundle.scene.parent;

    const grip = bundle.sockets.grip_primary ?? bundle.sockets.IK_Palm_Primary;
    if (grip) bundle.scene.position.set(-grip[0], -grip[1], -grip[2]);
    else bundle.scene.position.set(0, 0, 0);

    const targetSocket = parentSocketObject ?? bodyRef?.current?.socket(socket) ?? fallbackSocketRef.current;
    if (targetSocket && bundle.scene.parent !== targetSocket) targetSocket.add(bundle.scene);

    const runtimes = new Map<string, HeldJointEntry>();
    for (const b of bundle.bodies) {
      const j = b.joint;
      if (!j) continue;
      const d = j.drive;
      const rt: HeldJointEntry = {
        nodeName: b.nodeName,
        role: j.role ?? b.role,
        kind: j.kind,
        object: b.object,
        axis: new THREE.Vector3().fromArray(j.axis).normalize(),
        restPosition: b.object.position.clone(),
        restQuaternion: b.object.quaternion.clone(),
        q: 0,
        v: 0,
        positionTarget: d?.positionTarget ?? null,
        velocityTarget: d?.velocityTarget ?? 0,
        drive: d,
        limits: j.limits ? [j.limits[0], j.limits[1]] : null,
        limitStiffness: j.limitStiffness ?? null,
        limitDamping: j.limitDamping ?? 0,
        inertia: effectiveInertia(b, j),
        rapierJoint: null,
        parentBody: null,
        childBody: null,
        unlatched: false,
        detached: false,
        getCoordinate: () => rt.q,
        applyTarget: (t: number) => {
          clampAndAssignTarget(rt, t);
        },
        applyImpactImpulse: () => "intact",
      };
      runtimes.set(rt.nodeName, rt);
      registry?.add(rt);
    }
    runtimesRef.current = runtimes;

    return () => {
      for (const rt of runtimes.values()) {
        registry?.delete(rt);
        rt.object.position.copy(rt.restPosition);
        rt.object.quaternion.copy(rt.restQuaternion);
      }
      runtimesRef.current = new Map();
      if (bundle.scene.parent) bundle.scene.parent.remove(bundle.scene);
      if (savedParent) savedParent.add(bundle.scene);
      bundle.scene.position.copy(savedPos);
      bundle.scene.quaternion.copy(savedQuat);
      releaseBundleMount(bundle);
    };
  }, [bundle, socket, bodyRef, parentSocketObject, registry]);

  useFrame((_, rawDt) => {
    const dt = Math.min(Math.max(rawDt, 0), 0.05);
    if (dt > 0 && runtimesRef.current.size > 0) {
      const substeps = 4;
      const h = dt / substeps;
      for (const rt of runtimesRef.current.values()) {
        if (rt.kind === "fixed") continue;
        const d = rt.drive;
        const invM = d?.mode === "acceleration" ? 1 : 1 / rt.inertia;
        const k = (d?.stiffness ?? 0) * invM;
        const c = (d?.damping ?? 0) * invM;
        for (let s = 0; s < substeps; s++) {
          let acc = 0;
          if (rt.positionTarget !== null && k > 0) {
            acc += k * (rt.positionTarget - rt.q);
          }
          acc += c * (rt.velocityTarget - rt.v);
          rt.v = (rt.v + h * acc) / (1 + h * c);
          rt.q += h * rt.v;
          if (rt.limits) {
            if (rt.q < rt.limits[0]) {
              rt.q = rt.limits[0];
              if (rt.v < 0) rt.v = 0;
            } else if (rt.q > rt.limits[1]) {
              rt.q = rt.limits[1];
              if (rt.v > 0) rt.v = 0;
            }
          }
        }
        if (rt.kind === "prismatic") {
          rt.object.position.set(
            rt.restPosition.x + rt.axis.x * rt.q,
            rt.restPosition.y + rt.axis.y * rt.q,
            rt.restPosition.z + rt.axis.z * rt.q,
          );
        } else if (rt.kind === "revolute") {
          _stepQuat.setFromAxisAngle(rt.axis, rt.q);
          rt.object.quaternion.copy(rt.restQuaternion).multiply(_stepQuat);
        }
      }
    }

    bundle.scene.updateWorldMatrix(true, true);
    _invScene.copy(bundle.scene.matrixWorld).invert();
    for (const entry of colliderEntries) {
      const col = entry.ref.current;
      if (!entry.body.joint || !col) continue;
      _colliderPose
        .multiplyMatrices(_invScene, entry.body.object.matrixWorld)
        .multiply(entry.localMatrix)
        .decompose(_colliderPos, _colliderQuat, _colliderScale);
      col.setTranslationWrtParent(_colliderPos);
      col.setRotationWrtParent(_colliderQuat);
    }

    const rb = rbRef.current;
    const targetSocket = parentSocketObject ?? bodyRef?.current?.socket(socket) ?? fallbackSocketRef.current;
    if (!rb || !targetSocket) return;
    if (bundle.scene.parent !== targetSocket) targetSocket.add(bundle.scene);
    bundle.scene.getWorldPosition(_worldPos);
    bundle.scene.getWorldQuaternion(_worldQuat);
    rb.setNextKinematicTranslation(_worldPos);
    rb.setNextKinematicRotation(_worldQuat);
  });

  useImperativeHandle(ref, () => {
    return {
      socket,
      get rigidBody() { return rbRef.current; },
      setJointTarget(nodeName: string, target: number): number {
        const rt = runtimesRef.current.get(nodeName);
        if (!rt) throw new KhrValidationError(`@khr3/body: HeldItem has no joint named "${nodeName}"`);
        return clampAndAssignTarget(rt, target);
      },
      setRoleTarget(role: string, target: number): number {
        let matched = false;
        let clamped = target;
        for (const rt of runtimesRef.current.values()) {
          if (rt.role === role) { clamped = clampAndAssignTarget(rt, target); matched = true; }
        }
        if (!matched) throw new KhrValidationError(`@khr3/body: HeldItem has no joint with role "${role}"`);
        return clamped;
      },
      getRoleValue(role: string): number {
        for (const rt of runtimesRef.current.values()) {
          if (rt.role === role) return rt.q;
        }
        throw new KhrValidationError(`@khr3/body: HeldItem has no joint with role "${role}"`);
      },
    };
  }, [socket]);

  return (
    <>
      <group ref={fallbackSocketRef} name={`HeldItem_Fallback_${socket}`} />
      <RigidBody ref={rbRef} type="kinematicPosition" colliders={false} sensor userData={mergedUserData}>
        {colliderEntries.map((e) => (
          <KhrCollider key={e.key} ref={e.ref} c={e.spec} position={e.position} quaternion={e.quaternion} />
        ))}
      </RigidBody>
    </>
  );
}
