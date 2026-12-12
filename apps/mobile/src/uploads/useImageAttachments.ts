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
import { useCallback, useRef, useState } from 'react';

import { t } from '../i18n';
import type { PromptAttachment } from './attachment';
import { cameraGate } from './camera';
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

export type PendingStatus = 'preparing' | 'ready' | 'error';

export interface PendingImage extends PickedImage {
  key: string;
  /** Local URI used by the chip thumbnail (the original, always readable). */
  previewUri: string;
  status: PendingStatus;
  attachment?: PromptAttachment;
  problem?: UploadProblem | 'network';
  errorText?: string;
}

export interface ImageAttachmentsApi {
  items: PendingImage[];
  /** At least one image is still being prepared — sending waits for it. */
  busy: boolean;
  /** Images that can be sent right now. */
  ready: PromptAttachment[];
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
  /** Composer notice line (limit / permission copy). */
  onNotice?: (message: string) => void;
}

function problemText(problem: UploadProblem | 'network', transport: UploadTransport): string {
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
    default:
      return t('mobile.upload.failed');
  }
}

export function useImageAttachments(options: ImageAttachmentsOptions): ImageAttachmentsApi {
  const { transport, connection, unavailable = false, onNotice } = options;
  const [items, setItems] = useState<PendingImage[]>([]);
  const seq = useRef(0);
  /** Serialize preparation so two picks cannot race the same limit. */
  const chain = useRef<Promise<void>>(Promise.resolve());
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

  const runPrepare = useCallback(
    async (image: PickedImage, key: string) => {
      try {
        const prepared = await prepareImage(image, transport, connection);
        patch(key, {
          status: 'ready',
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
        const problem = error instanceof ImagePrepareError ? error.problem : 'network';
        patch(key, {
          status: 'error',
          problem,
          errorText: problemText(problem, transport),
        });
        notice(problemText(problem, transport));
      }
    },
    [connection, notice, patch, transport],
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
    setItems((current) => current.filter((item) => item.key !== key));
  }, []);

  const retry = useCallback(
    async (key: string) => {
      const target = itemsRef.current.find((item) => item.key === key);
      if (!target) return;
      patch(key, { status: 'preparing', problem: undefined, errorText: undefined });
      chain.current = chain.current.then(() => runPrepare(target, key));
      await chain.current;
    },
    [patch, runPrepare],
  );

  const clear = useCallback(() => {
    setItems([]);
  }, []);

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
