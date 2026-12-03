# `@khr3/body` API and Configuration Guide

`@khr3/body` provides the SI first-person and third-person player body constants (`BODY_SI`, `BODY_MOVE_TUNE`, `BODY_SOCKET_IDS` in [`../src/index.ts`](../src/index.ts)) plus the React Three Fiber glue components (`<KhrBody>`, `setFirstPersonHeadCull`, `requestSafePointerLock` in [`../src/KhrBody.tsx`](../src/KhrBody.tsx) and `<HeldItem>` in [`../src/HeldItem.tsx`](../src/HeldItem.tsx), exported under `@khr3/body/react` in [`../src/react.ts`](../src/react.ts)) layered directly on `@pinkaphant/ecctrl` (`>=2.0.4-beta.12`) and `@khr3/core` (`>=0.2.20`).

---

## Import Paths

```ts
import {
  BODY_SI,
  BODY_MOVE_TUNE,
  BODY_SOCKET_IDS,
  bodyRestCenterY,
  bodyStandingHeight,
  bodyEyeOffsetY,
  bodyCameraDistance,
  scaleBodySiForHeight,
  bodySpawnPosition,
  stepCameraSync,
  withExcludeCharacterRay,
  type BodyPerspective,
  type BodySiConstants,
  type BodySocketId,
} from "@khr3/body";

import {
  KhrBody,
  HeldItem,
  setFirstPersonHeadCull,
  requestSafePointerLock,
  type KhrBodyHandle,
  type KhrBodyProps,
  type HeldItemHandle,
  type HeldItemProps,
} from "@khr3/body/react";
```

---

## Package Exports

| Path | Main exports |
| --- | --- |
| `@khr3/body` | Zero-dependency SI body dimensions & helpers (`BODY_SI`, `BODY_MOVE_TUNE`, `BODY_SOCKET_IDS`, `bodyRestCenterY`, `bodyStandingHeight`, `bodyEyeOffsetY`, `bodyCameraDistance`, `scaleBodySiForHeight`, `bodySpawnPosition`, `stepCameraSync`, `withExcludeCharacterRay`) |
| `@khr3/body/react` | `<KhrBody>`, `<HeldItem>`, `setFirstPersonHeadCull`, `requestSafePointerLock`, `KhrBodyHandle`, `KhrBodyProps`, `HeldItemHandle`, `HeldItemProps` (plus re-exports of `@khr3/body`) |

---

## First-Person & Third-Person Embodiment

- **`perspective` (`"first" | "third"`, default `"first"`)**: Syncs `<Ecctrl lockForward>` (`true` in `"first"`, `false` in `"third"`), `<EcctrlCameraControls>` dolly distance (`si.firstPersonDistance = 0.02 m` vs `si.thirdPersonDistance = 3.2 m`), and `KhrBody_ViewModel` visibility.
- **Shadow-Preserving 1P Head Guillotine (`firstPersonCullRoot` / `setFirstPersonHeadCull`)**: Disables `colorWrite` and `depthWrite` on cloned per-mesh material instances under the avatar's `head` bone in `"first"` person so eyeballs, teeth, and hair never clip the camera while `WebGLShadowMap` still renders the full head silhouette onto world surfaces.
- **Pointer Lock & Shooter Actions (`pointerLockOnClick`, `onPrimaryAction`, `onSecondaryActionChange`)**: Safely engages `EcctrlCameraControls.lockPointer()` on primary click without unhandled promise rejections and forwards primary/secondary mouse actions via stable refs.
- **Custom Gravity & Moving Platforms**: Syncs `EcctrlCameraControls.setUp` to `ecctrl.upAxis` when `enableCustomGravity` is active and rotates the camera with `ecctrl.turnOnYQuat` on rotating platforms.
