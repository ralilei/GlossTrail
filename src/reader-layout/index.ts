import type { ReaderLayoutPrimitives } from "../cleanroom-contracts/reader-layout";
import {
  V3_DEFAULT_SETTINGS, applyDeviceProfile, autoFocus, captureDeviceProfile, detectDeviceKey, deviceKeys, isMobileHost, resolveLibraryTheme, resolveReaderTheme,
} from "./preferences";
import { selectionPaint, selectionRect, veil } from "./viewport";

export * from "./preferences";
export * from "./viewport";
export { Paginator } from "./paginator";
export { V3_DEFAULT_SETTINGS };

export const primitives: ReaderLayoutPrimitives = {
  deviceKeys, resolveReaderTheme, resolveLibraryTheme, detectDeviceKey, applyDeviceProfile,
  captureDeviceProfile, isMobileHost, autoFocus, selectionRect, veil, selectionPaint,
};
