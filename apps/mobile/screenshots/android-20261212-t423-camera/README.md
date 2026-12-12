# T423 camera attach — Android emulator evidence (2026-12-12)

`adb -s emulator-5554` (Pixel_7_API_36_c, 720×1600 @320dpi), build `app-debug.apk`
from `./gradlew :app:installDebug` after `npx expo prebuild --platform all`.

| file | what it shows |
| --- | --- |
| 01-attach-menu.png | `＋` opens the two-row panel: Photo library / Take a photo (labels complete; the English label was `Choose from lib…` before the copy fix, see commit log) |
| 02-android-camera-permission.png | OS camera permission dialog — proves `android.permission.CAMERA` is declared and the runtime request reaches the system |
| 03-permission-denied-notice.png | Deny → readable notice `Camera access is off. Enable it in Settings › Nini › Camera, then try again.`; composer intact, no chip, no crash |
| 04-camera-opened.png | `com.android.camera2/CaptureActivity` in front — the capture intent resolved |
| 05-chip-1of4-after-capture.png | After the shutter: chip `1/4`, limit `4 × 10 MiB`, upload finished (the file appears under the service's `uploads/`) |
| 06-menu-with-draft-and-chip.png | Menu open with a draft + an existing chip: both entries stay reachable, count still 1/4 |
| 07-cancel-keeps-draft.png | Cancel (✕) in the camera → back to the composer, draft `draft-kept-test` kept, chip untouched |
| 08-ios-simulator-running.png | iOS debug build installed and rendering from Metro on "Nini 390 Shot" |
