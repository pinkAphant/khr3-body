import { CameraControlsImpl } from "@react-three/drei";
import { Ecctrl, type EcctrlHandle, type EcctrlProps, type EcctrlUserDataType, type MovementInput } from "@pinkaphant/ecctrl";
import { EcctrlCameraControls, type EcctrlCameraControlsHandle } from "@pinkaphant/ecctrl/camera";
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import * as THREE from "three";
import {
  BODY_MOVE_TUNE,
  BODY_SI,
  BODY_SOCKET_IDS,
  bodyCameraDistance,
  bodyEyeOffsetY,
  bodyRestCenterY,
  stepCameraSync,
  type BodyPerspective,
  type BodySiConstants,
  type BodySocketId,
} from "./index.js";

export { stepCameraSync };

export interface KhrBodyHandle {
  readonly ecctrl: EcctrlHandle | null;
  readonly cameraControls: EcctrlCameraControlsHandle | null;
  readonly perspective: BodyPerspective;
  setPerspective(next: BodyPerspective, smooth?: boolean): void;
  lockPointer(): void;
  unlockPointer(): void;
  socket(id: BodySocketId): THREE.Object3D | null;
  syncCameraStep(pos: { x: number; y: number; z: number }): void;
}

export interface KhrBodyProps extends Omit<EcctrlProps, "ref"> {
  readonly ref?: Ref<KhrBodyHandle>;
  readonly si?: BodySiConstants;
  readonly perspective?: BodyPerspective;
  readonly onPerspectiveChange?: (next: BodyPerspective) => void;
  readonly smoothCamera?: boolean;
  readonly makeDefaultCamera?: boolean;
  readonly enableInput?: boolean;
  readonly pointerLockOnClick?: boolean;
  readonly onPointerLockChange?: (locked: boolean) => void;
  readonly onPrimaryAction?: () => void;
  readonly onSecondaryActionChange?: (held: boolean) => void;
  readonly followPlatformYaw?: boolean;
  readonly firstPersonCullRoot?: THREE.Object3D | null;
  readonly viewModelChildren?: ReactNode;
  readonly socketOffsets?: Partial<Record<BodySocketId, readonly [number, number, number]>>;
}

const DEFAULT_SOCKET_OFFSETS: Readonly<Record<BodySocketId, readonly [number, number, number]>> = Object.freeze({
  Socket_Hand_R: [0.22, -0.18, -0.38],
  Socket_Hand_L: [-0.22, -0.18, -0.38],
  Socket_Head: [0, 0, -0.12],
  Socket_Back: [0, -0.25, 0.28],
});

const SHOOTER_MOUSE_BUTTONS = {
  left: CameraControlsImpl.ACTION.NONE,
  middle: CameraControlsImpl.ACTION.NONE,
  right: CameraControlsImpl.ACTION.NONE,
  wheel: CameraControlsImpl.ACTION.NONE,
} as const;

const _partialMove: MovementInput = {
  forward: false,
  backward: false,
  leftward: false,
  rightward: false,
  run: false,
  jump: false,
};
const _upScratch = new THREE.Vector3();
const _camCurrDir = new THREE.Vector3();
const _camFinalDir = new THREE.Vector3();
const _camTurnCross = new THREE.Vector3();

/**
 * Shadow-preserving first-person head/hair guillotine: disables `colorWrite` and `depthWrite` on
 * cloned per-mesh material instances under `root` so the local 1st-person camera never clips into
 * eyeballs/teeth/hair while `WebGLShadowMap` still renders the full head shadow onto the world.
 */
export function setFirstPersonHeadCull(root: THREE.Object3D | null | undefined, culled: boolean): void {
  if (!root) return;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    if (culled && !mesh.userData.__khrBodyHeadMatCloned) {
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map((m) => m.clone())
        : mesh.material.clone();
      mesh.userData.__khrBodyHeadMatCloned = true;
    }
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      if (culled) {
        if (!mat.userData.__khrBodyPrevWrite) {
          mat.userData.__khrBodyPrevWrite = [mat.colorWrite, mat.depthWrite];
        }
        mat.colorWrite = false;
        mat.depthWrite = false;
      } else if (mat.userData.__khrBodyPrevWrite) {
        const [cw, dw] = mat.userData.__khrBodyPrevWrite as [boolean, boolean];
        mat.colorWrite = cw;
        mat.depthWrite = dw;
      }
    }
  });
}

export function requestSafePointerLock(
  cam: EcctrlCameraControlsHandle | null,
  fallbackDom?: HTMLElement | null,
): void {
  if (!cam) return;
  const target = (cam as unknown as { _domElement?: HTMLElement })._domElement ?? fallbackDom ?? null;
  if (!target || typeof target.requestPointerLock !== "function") return;
  const hadOwn = Object.prototype.hasOwnProperty.call(target, "requestPointerLock");
  const origRequest = target.requestPointerLock;
  target.requestPointerLock = function (this: HTMLElement, ...args: Parameters<HTMLElement["requestPointerLock"]>) {
    const res = Reflect.apply(origRequest, this, args) as unknown as Promise<void> | undefined;
    if (res && typeof res.catch === "function") res.catch(() => cam.unlockPointer());
    return res as ReturnType<HTMLElement["requestPointerLock"]>;
  };
  try {
    cam.lockPointer();
  } catch {
    cam.unlockPointer();
  } finally {
    if (hadOwn) target.requestPointerLock = origRequest;
    else delete (target as { requestPointerLock?: unknown }).requestPointerLock;
  }
}

function BodyInput({
  active,
  ecctrlRef,
  onToggleViewRef,
}: {
  readonly active: boolean;
  readonly ecctrlRef: RefObject<EcctrlHandle | null>;
  readonly onToggleViewRef: RefObject<(() => void) | null>;
}) {
  const keysRef = useRef({ w: false, s: false, a: false, d: false, shift: false, space: false, dirty: false });
  const wasActiveRef = useRef(active);

  useEffect(() => {
    if (!active || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKey = (down: boolean) => (e: KeyboardEvent) => {
      if (down && !e.repeat && e.code === "KeyV" && onToggleViewRef.current) {
        onToggleViewRef.current();
        return;
      }
      const k = keysRef.current;
      if (e.code === "KeyW" || e.code === "ArrowUp") { if (k.w !== down) { k.w = down; k.dirty = true; } }
      else if (e.code === "KeyS" || e.code === "ArrowDown") { if (k.s !== down) { k.s = down; k.dirty = true; } }
      else if (e.code === "KeyA" || e.code === "ArrowLeft") { if (k.a !== down) { k.a = down; k.dirty = true; } }
      else if (e.code === "KeyD" || e.code === "ArrowRight") { if (k.d !== down) { k.d = down; k.dirty = true; } }
      else if (e.code === "ShiftLeft" || e.code === "ShiftRight") { if (k.shift !== down) { k.shift = down; k.dirty = true; } }
      else if (e.code === "Space") { if (k.space !== down) { k.space = down; k.dirty = true; } }
    };
    const onBlur = () => {
      const k = keysRef.current;
      if (k.w || k.s || k.a || k.d || k.shift || k.space) {
        k.w = false; k.s = false; k.a = false; k.d = false; k.shift = false; k.space = false;
        k.dirty = true;
      }
    };
    const kd = onKey(true);
    const ku = onKey(false);
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("blur", onBlur);
    };
  }, [active, onToggleViewRef]);

  useFrame(() => {
    const ctrl = ecctrlRef.current;
    if (!ctrl) return;
    if (!active) {
      if (wasActiveRef.current) {
        const k = keysRef.current;
        k.w = false; k.s = false; k.a = false; k.d = false; k.shift = false; k.space = false; k.dirty = false;
        _partialMove.forward = false; _partialMove.backward = false; _partialMove.leftward = false;
        _partialMove.rightward = false; _partialMove.run = false; _partialMove.jump = false;
        ctrl.setMovement(_partialMove);
        wasActiveRef.current = false;
      }
      return;
    }
    wasActiveRef.current = true;
    const k = keysRef.current;
    if (!k.dirty) return;
    k.dirty = false;
    _partialMove.forward = k.w;
    _partialMove.backward = k.s;
    _partialMove.leftward = k.a;
    _partialMove.rightward = k.d;
    _partialMove.run = k.shift;
    _partialMove.jump = k.space;
    ctrl.setMovement(_partialMove);
  });

  return null;
}

export function KhrBody({
  ref,
  si = BODY_SI,
  perspective: controlledPerspective,
  onPerspectiveChange,
  smoothCamera,
  makeDefaultCamera = true,
  enableInput = true,
  pointerLockOnClick = false,
  onPointerLockChange,
  onPrimaryAction,
  onSecondaryActionChange,
  followPlatformYaw = true,
  firstPersonCullRoot,
  enable = true,
  viewModelChildren,
  socketOffsets,
  children,
  userData: callerUserData,
  position,
  lockForward: callerLockForward,
  ...ecctrlProps
}: KhrBodyProps) {
  const [internalPerspective, setInternalPerspective] = useState<BodyPerspective>(controlledPerspective ?? "first");
  const perspective: BodyPerspective = controlledPerspective ?? internalPerspective;

  const ecctrlRef = useRef<EcctrlHandle | null>(null);
  const camControlsRef = useRef<EcctrlCameraControlsHandle | null>(null);
  const viewModelGroupRef = useRef<THREE.Group | null>(null);
  const socketMapRef = useRef<Record<BodySocketId, THREE.Group | null>>({
    Socket_Hand_R: null, Socket_Hand_L: null, Socket_Head: null, Socket_Back: null,
  });

  const onPerspChangeRef = useRef(onPerspectiveChange);
  onPerspChangeRef.current = onPerspectiveChange;
  const onPrimaryRef = useRef(onPrimaryAction);
  onPrimaryRef.current = onPrimaryAction;
  const onSecondaryRef = useRef(onSecondaryActionChange);
  onSecondaryRef.current = onSecondaryActionChange;
  const onPointerLockRef = useRef(onPointerLockChange);
  onPointerLockRef.current = onPointerLockChange;

  const toggleViewRef = useRef<(() => void) | null>(null);
  toggleViewRef.current = onPerspectiveChange
    ? () => onPerspChangeRef.current?.(perspective === "first" ? "third" : "first")
    : null;

  const eyeOffsetY = useMemo(() => bodyEyeOffsetY(si), [si]);
  const defaultPosition = useMemo<[number, number, number]>(() => [0, bodyRestCenterY(si), 0], [si]);
  const effectiveSmooth = smoothCamera ?? perspective === "third";
  const effectiveLockForward = callerLockForward ?? perspective === "first";

  const glDom = useThree((s) => (s.gl?.domElement as HTMLElement | undefined) ?? null);
  const eventsDom = useThree((s) => (s.events?.connected as HTMLElement | undefined) ?? null);
  const hasDomCanvas = typeof glDom?.setAttribute === "function";

  const mergedUserData = useMemo<EcctrlUserDataType & Record<string, unknown>>(() => {
    const prev = (callerUserData as Record<string, unknown> | undefined) ?? {};
    const prevEcctrl = (prev.ecctrl as Record<string, unknown> | undefined) ?? {};
    return { ...prev, ecctrl: { excludeVehicleRay: true, ...prevEcctrl } };
  }, [callerUserData]);

  // Apply 1P/3P camera dolly distance + Ecctrl lockForward
  useLayoutEffect(() => {
    ecctrlRef.current?.setLockForward(effectiveLockForward);
    const cam = camControlsRef.current;
    if (cam) {
      cam.dollyTo?.(bodyCameraDistance(perspective, si), false);
      cam.update?.(0);
    }
  }, [effectiveLockForward, perspective, si]);

  // Apply shadow-preserving 1P head guillotine whenever `firstPersonCullRoot` or `perspective` changes
  useLayoutEffect(() => {
    if (!firstPersonCullRoot) return;
    setFirstPersonHeadCull(firstPersonCullRoot, Boolean(enable && perspective === "first"));
    return () => {
      setFirstPersonHeadCull(firstPersonCullRoot, false);
    };
  }, [enable, firstPersonCullRoot, perspective]);

  // Optional safe pointer lock + shooter mouse bindings
  useEffect(() => {
    if (!enable || !pointerLockOnClick || !hasDomCanvas || typeof document === "undefined") return;
    const lockTarget = eventsDom ?? glDom!;
    const onDown = (e: PointerEvent) => {
      if (e.button === 0) {
        if (!document.pointerLockElement) requestSafePointerLock(camControlsRef.current, lockTarget);
        onPrimaryRef.current?.();
      } else if (e.button === 2) {
        onSecondaryRef.current?.(true);
      }
    };
    const onUp = (e: PointerEvent) => {
      if (e.button === 2) onSecondaryRef.current?.(false);
    };
    const onLockChange = () => {
      const el = document.pointerLockElement;
      const locked = el === lockTarget || el === glDom;
      onPointerLockRef.current?.(locked);
      if (!locked) onSecondaryRef.current?.(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape" && document.pointerLockElement) {
        camControlsRef.current?.unlockPointer?.();
        document.exitPointerLock?.();
      }
    };
    lockTarget.addEventListener("pointerdown", onDown);
    window.addEventListener("pointerup", onUp);
    document.addEventListener("pointerlockchange", onLockChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      lockTarget.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointerlockchange", onLockChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [enable, eventsDom, glDom, hasDomCanvas, pointerLockOnClick]);

  useImperativeHandle(ref, () => ({
    get ecctrl() { return ecctrlRef.current; },
    get cameraControls() { return camControlsRef.current; },
    get perspective() { return perspective; },
    setPerspective(next: BodyPerspective, smooth = true) {
      if (controlledPerspective === undefined) setInternalPerspective(next);
      onPerspChangeRef.current?.(next);
      ecctrlRef.current?.setLockForward(callerLockForward ?? next === "first");
      camControlsRef.current?.dollyTo?.(bodyCameraDistance(next, si), smooth);
    },
    lockPointer() { requestSafePointerLock(camControlsRef.current, eventsDom ?? glDom); },
    unlockPointer() { camControlsRef.current?.unlockPointer?.(); },
    socket(id: BodySocketId) { return socketMapRef.current[id] ?? null; },
    syncCameraStep(pos: { x: number; y: number; z: number }) {
      stepCameraSync(
        camControlsRef.current as unknown as Parameters<typeof stepCameraSync>[0],
        pos, eyeOffsetY, effectiveSmooth, ecctrlRef.current?.bodyYAxis,
      );
    },
  }), [callerLockForward, controlledPerspective, effectiveSmooth, eventsDom, eyeOffsetY, glDom, perspective, si]);

  return (
    <>
      <BodyInput active={Boolean(enable && enableInput)} ecctrlRef={ecctrlRef} onToggleViewRef={toggleViewRef} />

      <Ecctrl
        ref={ecctrlRef}
        enable={enable}
        position={position ?? defaultPosition}
        capsuleHalfHeight={si.capsuleHalfHeight}
        capsuleRadius={si.capsuleRadius}
        floatHeight={si.floatHeight}
        lockForward={effectiveLockForward}
        maxWalkVel={BODY_MOVE_TUNE.maxWalkVel}
        maxRunVel={BODY_MOVE_TUNE.maxRunVel}
        accDeltaTime={BODY_MOVE_TUNE.accDeltaTime}
        decDeltaTime={BODY_MOVE_TUNE.decDeltaTime}
        slideGripFactor={BODY_MOVE_TUNE.slideGripFactor}
        moveImpulsePointOffset={BODY_MOVE_TUNE.moveImpulsePointOffset}
        airDragFactor={BODY_MOVE_TUNE.airDragFactor}
        enableToggleRun={BODY_MOVE_TUNE.enableToggleRun}
        {...ecctrlProps}
        userData={mergedUserData}
      >
        {children}
      </Ecctrl>

      {hasDomCanvas ? (
        <EcctrlCameraControls
          ref={camControlsRef}
          makeDefault={makeDefaultCamera}
          minDistance={0.01}
          maxDistance={Math.max(8, si.thirdPersonDistance * 3)}
          minPolarAngle={0.08}
          maxPolarAngle={Math.PI - 0.08}
          smoothTime={perspective === "first" ? 0.02 : 0.08}
          draggingSmoothTime={0.02}
          mouseButtons={pointerLockOnClick ? SHOOTER_MOUSE_BUTTONS : undefined}
        />
      ) : null}

      <BodyPostEcctrlSync
        enable={enable}
        perspective={perspective}
        si={si}
        ecctrlRef={ecctrlRef}
        camControlsRef={camControlsRef}
        viewModelGroupRef={viewModelGroupRef}
        eyeOffsetY={eyeOffsetY}
        smoothCamera={effectiveSmooth}
        syncCustomGravityUp={Boolean(ecctrlProps.enableCustomGravity)}
        followPlatformYaw={followPlatformYaw}
      />

      <group ref={viewModelGroupRef} name="KhrBody_ViewModel" visible={perspective === "first"}>
        {BODY_SOCKET_IDS.map((id) => {
          const off = socketOffsets?.[id] ?? DEFAULT_SOCKET_OFFSETS[id];
          return (
            <group
              key={id}
              name={id}
              position={[off[0], off[1], off[2]]}
              ref={(g) => { socketMapRef.current[id] = g; }}
            />
          );
        })}
        {viewModelChildren}
      </group>
    </>
  );
}

function BodyPostEcctrlSync({
  enable,
  perspective,
  si,
  ecctrlRef,
  camControlsRef,
  viewModelGroupRef,
  eyeOffsetY,
  smoothCamera,
  syncCustomGravityUp,
  followPlatformYaw,
}: {
  readonly enable: boolean;
  readonly perspective: BodyPerspective;
  readonly si: BodySiConstants;
  readonly ecctrlRef: RefObject<EcctrlHandle | null>;
  readonly camControlsRef: RefObject<EcctrlCameraControlsHandle | null>;
  readonly viewModelGroupRef: RefObject<THREE.Group | null>;
  readonly eyeOffsetY: number;
  readonly smoothCamera: boolean;
  readonly syncCustomGravityUp: boolean;
  readonly followPlatformYaw: boolean;
}) {
  const initialDollyAppliedRef = useRef(false);

  useFrame((state) => {
    if (!enable) return;
    const handle = ecctrlRef.current;
    const cam = camControlsRef.current;

    if (cam && !initialDollyAppliedRef.current) {
      initialDollyAppliedRef.current = true;
      cam.dollyTo?.(bodyCameraDistance(perspective, si), false);
      cam.update?.(0);
    }

    if (handle) {
      stepCameraSync(
        cam as unknown as Parameters<typeof stepCameraSync>[0],
        handle.currPos, eyeOffsetY, smoothCamera, handle.bodyYAxis,
      );

      if (cam && syncCustomGravityUp && handle.upAxis.lengthSq() > 0) {
        _upScratch.copy(handle.upAxis);
        state.camera.up.lerp(_upScratch, 0.15);
        cam.setUp(state.camera.up);
      }

      if (cam && followPlatformYaw && handle.isOnPlatform) {
        _upScratch.copy(handle.upAxis.lengthSq() > 0 ? handle.upAxis : state.camera.up);
        state.camera.getWorldDirection(_camCurrDir).projectOnPlane(_upScratch).normalize();
        _camFinalDir.copy(_camCurrDir).applyQuaternion(handle.turnOnYQuat);
        _camTurnCross.crossVectors(_camCurrDir, _camFinalDir);
        let dot = THREE.MathUtils.clamp(_camCurrDir.dot(_camFinalDir), -1, 1);
        if (Math.abs(dot) < 1e-10) dot = 0;
        const angle = Math.atan2(_camTurnCross.dot(_upScratch), dot);
        if (Math.abs(angle) > 1e-7) cam.rotate(angle, 0, true);
      }
    }

    const vm = viewModelGroupRef.current;
    if (vm) {
      vm.position.copy(state.camera.position);
      vm.quaternion.copy(state.camera.quaternion);
    }
  });
  return null;
}
