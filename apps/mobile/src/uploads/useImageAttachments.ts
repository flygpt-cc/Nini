/**
 * Composer attachment state: pick | capture → prepare → (upload | base64) → chip.
 *
 * One hook owns the whole lifecycle so the screen only reads `items`:
 *
 *   picking   → `status: 'preparing'` (spinner on the chip)
 *   ready     → `attachment` is the exact object for `attachments[]`
 *   error     → `problem` + localized copy; the chip offers 重试 / 删除
 *
 * Limits come from `limits.ts` (direct 4×10 MiB, relay 2×1.5 MiB). A refused
 * pick or an over-limit image is *reported*, never silently dropped.
 */

import * as ImagePicker from 'expo-image-picker';
import { useCallback, useEffect, useRef, useState } from 'react';

import { t } from '../i18n';
import type { PromptAttachment } from './attachment';
import { cameraGate } from './camera';
import {
  chipStatusFor,
  classifyUploadFailure,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  initialUploadLifecycle,
  uploadReducer,
  type UploadChipStatus,
  type UploadEvent,
  type UploadLifecycle,
} from './lifecycle';
import {
  formatBytes,
  limitsFor,
  remainingSlots,
  type UploadProblem,
  type UploadTransport,
} from './limits';
import {
  ImagePrepareError,
  pickedFromAsset,
  prepareImage,
  type DirectConnection,
  type PickedImage,
} from './prepare';

export type PendingStatus = UploadChipStatus;

export interface PendingImage extends PickedImage {
  key: string;
  /** Local URI used by the chip thumbnail (the original, always readable). */
  previewUri: string;
  status: PendingStatus;
  /** Upload state machine for this image (see `lifecycle.ts`). */
  lifecycle: UploadLifecycle;
  attachment?: PromptAttachment;
  problem?: UploadProblem | 'network' | 'timeout';
  errorText?: string;
}

export interface ImageAttachmentsApi {
  items: PendingImage[];
  /** At least one image is still being prepared — sending waits for it. */
  busy: boolean;
  /** Images that can be sent right now. */
  ready: PromptAttachment[];
  /** Failed chips (retryable) — sending continues without them, but says so. */
  failedCount: number;
  count: number;
  maxImages: number;
  /** `4 × 10 MiB` / `2 × 1.5 MiB`, transport specific. */
  limitLabel: string;
  pick(): Promise<void>;
  /**
   * Camera capture (`docs/UPLOADS.md`: photo library / camera). Same slot
   * budget and the same prepare → upload chain as `pick()`, one image at a
   * time — a refusal (demo / full / permission) is a notice, never a crash.
   */
  takePhoto(): Promise<void>;
  remove(key: string): void;
  retry(key: string): Promise<void>;
  clear(): void;
  /** Drop the ready images after a successful send. */
  clearReady(): void;
}

export interface ImageAttachmentsOptions {
  transport: UploadTransport;
  connection: DirectConnection | null;
  /**
   * `docs/UPLOADS.md` mock/demo rule: uploads are disabled with a readable
   * notice, never faked. The button stays tappable so the reason can be shown.
   */
  unavailable?: boolean;
  /** Per-upload deadline; defaults to `DEFAULT_UPLOAD_TIMEOUT_MS` (30 s). */
  uploadTimeoutMs?: number;
  /** Composer notice line (limit / permission copy). */
  onNotice?: (message: string) => void;
}

function problemText(
  problem: UploadProblem | 'network' | 'timeout',
  transport: UploadTransport,
): string {
  const limits = limitsFor(transport);
  switch (problem) {
    case 'too_many':
      return t('mobile.upload.tooMany', { count: limits.maxImages });
    case 'too_large':
      return t('mobile.upload.tooLarge', { size: formatBytes(limits.maxBytes) });
    case 'unsupported':
      return t('mobile.upload.unsupported');
    case 'empty':
      return t('mobile.upload.empty');
    case 'timeout':
      return t('mobile.upload.timeout');
    default:
      return t('mobile.upload.failed');
  }
}

export function useImageAttachments(options: ImageAttachmentsOptions): ImageAttachmentsApi {
  const {
    transport,
    connection,
    unavailable = false,
    uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
    onNotice,
  } = options;
  const [items, setItems] = useState<PendingImage[]>([]);
  const seq = useRef(0);
  /** Serialize preparation so two picks cannot race the same limit. */
  const chain = useRef<Promise<void>>(Promise.resolve());
  /**
   * One controller per in-flight upload, keyed by chip key: removing *this*
   * chip aborts *this* request and leaves every other upload alone.
   */
  const controllers = useRef(new Map<string, AbortController>());
  /** Keys whose chip was removed before / while its turn on the chain ran. */
  const cancelled = useRef(new Set<string>());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const limits = limitsFor(transport);

  const notice = useCallback(
    (message: string) => {
      onNotice?.(message);
    },
    [onNotice],
  );

  const patch = useCallback((key: string, update: Partial<PendingImage>) => {
    setItems((current) =>
      current.map((item) => (item.key === key ? { ...item, ...update } : item)),
    );
  }, []);

  /**
   * Drive the pure `uploadReducer` for one chip and derive its status from the
   * phase, so the chip and the machine can never disagree. Out-of-order events
   * return the same object and leave React untouched.
   */
  const transition = useCallback((key: string, event: UploadEvent) => {
    setItems((current) =>
      current.map((item) => {
        if (item.key !== key) return item;
        const lifecycle = uploadReducer(item.lifecycle, event);
        if (lifecycle === item.lifecycle) return item;
        return { ...item, lifecycle, status: chipStatusFor(lifecycle.phase) };
      }),
    );
  }, []);

  const runPrepare = useCallback(
    async (image: PickedImage, key: string) => {
      // The chip was withdrawn while this image waited on the prepare chain:
      // never start (or restart) a request for it.
      if (cancelled.current.has(key)) {
        cancelled.current.delete(key);
        return;
      }
      const controller = new AbortController();
      controllers.current.set(key, controller);
      transition(key, { type: 'start' });
      try {
        const prepared = await prepareImage(image, transport, connection, {
          signal: controller.signal,
          timeoutMs: uploadTimeoutMs,
        });
        // A success that lands after the chip was removed is discarded: the
        // user withdrew the image, it must not pop back into the composer.
        if (cancelled.current.has(key)) return;
        transition(key, { type: 'success' });
        patch(key, {
          attachment: prepared.attachment,
          size: prepared.size,
          mime: prepared.mime,
          name: prepared.name,
          width: prepared.width,
          height: prepared.height,
          problem: undefined,
          errorText: undefined,
        });
      } catch (error) {
        const failure = classifyUploadFailure(error);
        if (failure === 'aborted') {
          // Cancel is not a failure: no error chip, no notice. The chip is
          // already gone (remove) or about to be (clear).
          transition(key, { type: 'abort' });
          return;
        }
        if (failure === 'timeout') {
          // 超时 = retryable: the chip stays, says why, and offers 重试.
          transition(key, { type: 'timeout' });
          patch(key, {
            status: 'error',
            problem: 'timeout',
            errorText: t('mobile.upload.timeout'),
          });
          notice(t('mobile.upload.timeout'));
          return;
        }
        const problem = error instanceof ImagePrepareError ? error.problem : 'network';
        transition(key, { type: 'fail', reason: 'error' });
        patch(key, {
          status: 'error',
          problem,
          errorText: problemText(problem, transport),
        });
        notice(problemText(problem, transport));
      } finally {
        controllers.current.delete(key);
        cancelled.current.delete(key);
      }
    },
    [connection, notice, patch, transition, transport, uploadTimeoutMs],
  );

  const enqueue = useCallback(
    (image: PickedImage) => {
      seq.current += 1;
      const key = `img_${seq.current}`;
      const pending: PendingImage = {
        ...image,
        key,
        previewUri: image.uri,
        status: 'preparing',
        lifecycle: initialUploadLifecycle,
      };
      setItems((current) => [...current, pending]);
      chain.current = chain.current.then(() => runPrepare(image, key));
      return chain.current;
    },
    [runPrepare],
  );

  const pick = useCallback(async () => {
    if (unavailable) {
      notice(t('mobile.upload.demoDisabled'));
      return;
    }
    const remaining = remainingSlots(itemsRef.current.length, transport);
    if (remaining <= 0) {
      notice(problemText('too_many', transport));
      return;
    }
    // iOS PHPicker does not need the library permission, but the prompt is the
    // documented flow (NSPhotoLibraryUsageDescription) and the denial copy is
    // the only way to explain a broken picker.
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        notice(t('mobile.upload.permissionDenied'));
        return;
      }
    } catch {
      // A platform without the permission API: let the picker decide.
    }
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: remaining,
        quality: 1,
        exif: false,
      });
    } catch {
      notice(t('mobile.upload.failed'));
      return;
    }
    if (result.canceled) return;
    const assets = result.assets ?? [];
    if (assets.length === 0) return;
    if (assets.length > remaining) {
      notice(problemText('too_many', transport));
    }
    const accepted = assets.slice(0, remaining);
    for (const asset of accepted) enqueue(pickedFromAsset(asset));
  }, [enqueue, notice, transport, unavailable]);

  /**
   * Camera → one chip. Everything after the capture is shared with `pick()`:
   * `pickedFromAsset` normalizes the asset, `enqueue` pushes it onto the same
   * prepare chain, so MIME/size/transcode/upload rules cannot drift between the
   * two entries.
   */
  const takePhoto = useCallback(async () => {
    // Demo / budget are known before any native call, so they are reported the
    // same way `pick()` reports them (and skip waking the camera up).
    const remaining = remainingSlots(itemsRef.current.length, transport);
    let granted: boolean | null = true;
    if (!unavailable && remaining > 0) {
      try {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        granted = permission.granted;
      } catch {
        // No camera-permission API on this platform: let the capture decide.
        granted = null;
      }
    }
    const block = cameraGate({ unavailable, remaining, granted });
    if (block === 'permission') {
      notice(t('mobile.upload.cameraPermissionDenied'));
      return;
    }
    if (block === 'too_many') {
      notice(problemText('too_many', transport));
      return;
    }
    if (block === 'unavailable') {
      notice(t('mobile.upload.demoDisabled'));
      return;
    }
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 1,
        exif: false,
      });
    } catch {
      // No camera app / no camera (simulators) / the OS aborted the capture:
      // that is *not* "processing failed", so it gets its own sentence.
      notice(t('mobile.upload.cameraFailed'));
      return;
    }
    // Cancel (or back) returns to the composer untouched: no chip, no notice,
    // and the draft stays where it was.
    if (result.canceled) return;
    const asset = result.assets?.[0];
    if (!asset) return;
    void enqueue(pickedFromAsset(asset));
  }, [enqueue, notice, transport, unavailable]);

  const remove = useCallback((key: string) => {
    // Withdraw = cancel: abort the in-flight request (if any) and make sure a
    // preparation still waiting on the chain never starts. Removing only the
    // chip would leave the upload running and the bytes arriving.
    const pending = itemsRef.current.find((item) => item.key === key);
    if (pending && pending.status === 'preparing') cancelled.current.add(key);
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
    setItems((current) => current.filter((item) => item.key !== key));
  }, []);

  const retry = useCallback(
    async (key: string) => {
      const target = itemsRef.current.find((item) => item.key === key);
      if (!target) return;
      // Keep the reducer the single writer of `status`: `start` moves
      // failed → uploading (attempt+1) and derives `preparing`.
      patch(key, { problem: undefined, errorText: undefined });
      chain.current = chain.current.then(() => runPrepare(target, key));
      await chain.current;
    },
    [patch, runPrepare],
  );

  /** Abort every upload and make queued ones skip their turn. */
  const cancelAll = useCallback(() => {
    for (const item of itemsRef.current) cancelled.current.add(item.key);
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
  }, []);

  const clear = useCallback(() => {
    // Every chip goes: abort every upload that is still in flight (session
    // switch / composer reset) instead of letting requests finish in the void.
    cancelAll();
    setItems([]);
  }, [cancelAll]);

  // Unmount behaves like `clear()`: no request may outlive the composer.
  useEffect(() => () => cancelAll(), [cancelAll]);

  const clearReady = useCallback(() => {
    setItems((current) => current.filter((item) => item.status !== 'ready'));
  }, []);

  const ready = items
    .filter((item) => item.status === 'ready' && item.attachment)
    .map((item) => item.attachment as PromptAttachment);

  return {
    items,
    busy: items.some((item) => item.status === 'preparing'),
    ready,
    failedCount: items.filter((item) => item.status === 'error').length,
    count: items.length,
    maxImages: limits.maxImages,
    limitLabel: `${limits.maxImages} × ${formatBytes(limits.maxBytes)}`,
    pick,
    takePhoto,
    remove,
    retry,
    clear,
    clearReady,
  };
}
