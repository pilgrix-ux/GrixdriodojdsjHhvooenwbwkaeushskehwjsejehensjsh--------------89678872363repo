#!/usr/bin/env bash
set -euo pipefail

# Install the Android Emulator packages used by the GRIXDroid multi-version worker.
# Override GRIXDROID_ANDROID_API_LEVELS for a smaller install if disk is limited.

ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-}"
if [[ -z "$ANDROID_SDK_ROOT" ]]; then
  echo "Set ANDROID_SDK_ROOT to your Android SDK directory first." >&2
  exit 2
fi

API_LEVELS="${GRIXDROID_ANDROID_API_LEVELS:-31,32,33,34,35,36,37}"
IMAGE_TAG="${GRIXDROID_ANDROID_IMAGE_TAG:-google_apis}"
ABI="${GRIXDROID_ANDROID_ABI:-x86_64}"
DEVICE_MODELS="${GRIXDROID_DEVICE_MODELS:-pixel_6,pixel_6_pro,pixel_7,pixel_7_pro,pixel_8,pixel_8_pro,pixel_9,pixel_9_pro}"

case "$IMAGE_TAG" in
  google_apis|google_apis_playstore) ;;
  *) echo "GRIXDROID_ANDROID_IMAGE_TAG must be google_apis or google_apis_playstore." >&2; exit 2 ;;
esac
case "$ABI" in
  x86_64|arm64-v8a) ;;
  *) echo "GRIXDROID_ANDROID_ABI must be x86_64 or arm64-v8a." >&2; exit 2 ;;
esac

SDKMANAGER="${SDKMANAGER:-}"
if [[ -z "$SDKMANAGER" ]]; then SDKMANAGER="$(command -v sdkmanager || true)"; fi
if [[ -z "$SDKMANAGER" ]]; then
  SDKMANAGER="$(find "$ANDROID_SDK_ROOT/cmdline-tools" -type f -name sdkmanager -print -quit 2>/dev/null || true)"
fi
if [[ -z "$SDKMANAGER" || ! -x "$SDKMANAGER" ]]; then
  echo "Could not find an executable sdkmanager. Install Android SDK Command-line Tools or set SDKMANAGER." >&2
  exit 2
fi

AVDMANAGER="${AVDMANAGER:-}"
if [[ -z "$AVDMANAGER" ]]; then AVDMANAGER="$(dirname "$SDKMANAGER")/avdmanager"; fi
if [[ ! -x "$AVDMANAGER" ]]; then
  AVDMANAGER="$(find "$ANDROID_SDK_ROOT/cmdline-tools" -type f -name avdmanager -print -quit 2>/dev/null || true)"
fi
if [[ -z "$AVDMANAGER" || ! -x "$AVDMANAGER" ]]; then
  echo "Could not find an executable avdmanager under the Android SDK Command-line Tools." >&2
  exit 2
fi

IFS=',' read -r -a APIS <<< "$API_LEVELS"
if [[ "${#APIS[@]}" -eq 0 ]]; then
  echo "GRIXDROID_ANDROID_API_LEVELS cannot be empty." >&2
  exit 2
fi

# Query the current SDK catalog so API 36/37 can use the published 16 KB-page
# image variant when the standard image package is no longer offered.
AVAILABLE_PACKAGES="$("$SDKMANAGER" --sdk_root="$ANDROID_SDK_ROOT" --list)"
declare -A SEEN_APIS=()
IMAGES=()
for raw_api in "${APIS[@]}"; do
  api="$(echo "$raw_api" | tr -d '[:space:]')"
  case "$api" in
    31|32|33|34|35|36|37) ;;
    *) echo "Unsupported Android API level '$api'. Supported API levels are 31–37." >&2; exit 2 ;;
  esac
  if [[ -v "SEEN_APIS[$api]" ]]; then
    echo "Duplicate Android API level: $api" >&2
    exit 2
  fi
  SEEN_APIS["$api"]=1

  selected_image=""
  for tag in "$IMAGE_TAG" "${IMAGE_TAG}_ps16k"; do
    candidate="system-images;android-${api};${tag};${ABI}"
    if grep -Fq "$candidate" <<< "$AVAILABLE_PACKAGES"; then
      selected_image="$candidate"
      break
    fi
  done
  if [[ -z "$selected_image" ]]; then
    echo "No ${IMAGE_TAG} system image for Android API $api / $ABI was found in the SDK catalog." >&2
    echo "Check the output of: $SDKMANAGER --sdk_root=$ANDROID_SDK_ROOT --list" >&2
    echo "For recent releases, the catalog may offer a google_apis_ps16k image instead." >&2
    exit 1
  fi
  IMAGES+=("$selected_image")
done

PACKAGES=("platform-tools" "emulator" "${IMAGES[@]}")

echo "Accepting Android SDK licences..."
set +o pipefail
yes | "$SDKMANAGER" --sdk_root="$ANDROID_SDK_ROOT" --licenses
set -o pipefail

echo "Installing Android Emulator tools and ${#IMAGES[@]} system image(s)..."
"$SDKMANAGER" --sdk_root="$ANDROID_SDK_ROOT" "${PACKAGES[@]}"

echo "Verifying installed system images..."
for image in "${IMAGES[@]}"; do
  relative="${image#system-images;}"
  relative="${relative//;/\/}"
  image_dir="$ANDROID_SDK_ROOT/system-images/$relative"
  if [[ ! -f "$image_dir/source.properties" && ! -f "$image_dir/package.xml" ]]; then
    echo "The SDK manager did not install $image." >&2
    exit 1
  fi
  echo "  OK  $image"
done

echo "Verifying requested Pixel device definitions..."
device_list="$("$AVDMANAGER" list device -c)"
IFS=',' read -r -a MODELS <<< "$DEVICE_MODELS"
for raw_model in "${MODELS[@]}"; do
  model="$(echo "$raw_model" | tr -d '[:space:]')"
  if ! grep -Fxq "$model" <<< "$device_list"; then
    echo "Android SDK device definition '$model' is missing." >&2
    echo "Run: $AVDMANAGER list device -c" >&2
    exit 1
  fi
done

echo
echo "GRIXDroid Android SDK is ready."
echo "Copy these lines into the private .env.worker file:"
echo "GRIXDROID_SYSTEM_IMAGES=$(IFS=,; echo "${IMAGES[*]}")"
echo "GRIXDROID_DEVICE_MODELS=$(IFS=,; echo "${MODELS[*]}" | tr -d ' ')"
echo
echo "Keep .env.worker on the worker host. Never put worker credentials in VITE_ variables."
