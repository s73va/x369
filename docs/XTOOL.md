# Build x369 for an iPhone without a Mac (xtool)

[xtool](https://github.com/xtool-org/xtool) builds the SwiftPM package in this
repo into an iOS app on Linux or Windows (WSL) and installs it over USB. It
works with a free Apple ID; apps signed that way stop opening after 7 days,
so re-run the build to refresh them.

## One-time setup

Follow xtool's [Linux/Windows install guide](https://xtool.sh/documentation/xtooldocs/installation-linux):
Swift toolchain, `usbmuxd`, `Xcode.xip`, the `xtool` AppImage, then
`xtool setup` (pick "Password" for a free Apple ID). On Windows, pass the
iPhone into WSL with [usbipd-win](https://learn.microsoft.com/en-us/windows/wsl/connect-usb).

## Build and install

```sh
scripts/xtool-dev.sh          # build, install and launch on the plugged-in iPhone
scripts/xtool-dev.sh build    # build only
```

The script writes `build/xtool/Localizations.zlib` (the app's UI strings,
which Xcode makes in a build phase) and then runs `xtool dev`.

## How it differs from the Xcode build

| | Xcode project | xtool |
| --- | --- | --- |
| Config | `bitchat.xcodeproj` | `xtool.yml`, `xtool/Info.plist`, the `x369` library product in `Package.swift` |
| Bundle ID | from `Configs/` | `com.s73va.x369` |
| Share and notification extensions | yes | no |
| Push, push-to-talk, App Group, associated domains | yes (paid team) | no (a free Apple ID cannot sign them) |
| Launch screen | `LaunchScreen.storyboard` | plain launch screen from `UILaunchScreen` |
| App icon | asset catalog | `icon_1024x1024.png` |
| Plural strings | `LocalizablePlurals.xcstrings` | not bundled; a few counted labels may show their raw key |

Chat over Bluetooth, Nostr and the `/wallet` sandbox wallet do not need any of
the missing pieces.
