<picture>
  <source media="(prefers-color-scheme: dark)" srcset="Sources/Icons/RmacDPDark.png">
  <img alt="" width="96" src="Sources/Icons/RmacDPLight.png">
</picture>

# RmacDP

Run a second macOS user account in a window on your Mac so your macro can run in the background while you use your main desktop normally.

RmacDP connects to Apple's built-in Screen Sharing over `127.0.0.1` using a bundled `noVNC-ARD` viewer, and uses an input shield to keep macro events from the second account off your main desktop.

> [!WARNING]
> RmacDP uses Apple's Screen Sharing, which has macOS bugs that can affect your whole Mac after you disconnect.
>
> - **Your screen may flicker**, usually within 20 seconds. RmacDP briefly changes the display mode to fix a bug that leaves new windows stuck at the top left.
> - **Your screen can freeze** when the second account signs out. Finish [Set Up Logout](#automatic-logout-helper) before you rely on RmacDP, because its agent avoids the known cause. If it still happens, RmacDP tries to unfreeze the screen within a few seconds. If it stays frozen for more than a minute, restart your Mac.
> - **Signing the second account out can leave macOS busy until you restart.** An audio service (`audiomxd`) keeps looking for the closed session and uses most of a CPU core. One Mac crashed and restarted while this was happening. RmacDP keeps the account signed in when you disconnect to avoid this. If you do sign it out, restart your Mac when you can.
>
> Save your work in both accounts before you disconnect.

## Setup

The new build runs on Apple silicon with macOS 13.5 or later. It includes Node.js and the noVNC viewer. The older v0.1.1 download still needs a separate Node.js install.

1. Make a **Standard** account in **System Settings → Users & Groups**. Log it out completely before connecting. Switching users leaves the desktop running.
2. Open **RmacDP**. The launcher shows the next setup step and checks again when you return from System Settings.
3. Choose **Grant Access** to enable Accessibility for RmacDP. If the launcher asks, relaunch it to start the input shield.
4. Choose **Open Sharing** to turn on **Screen Sharing** and allow the second account.
5. Select the second account, enter its password, and choose **Connect**.
6. Finish [Set Up Logout](#automatic-logout-helper). It prevents the known screen freeze at sign-out and lets the viewer show the second account's pointer.

macOS controls permission prompts. Setup never logs you out or installs the logout helper without confirmation. If you used the earlier build, quit it before starting this one. Finish any remote work first since quitting can log out the other account.

### Sign-in timing

After the first picture appears, hover over the launcher's connection status to see elapsed milliseconds from **Connect**. The same timing line appears in Console under subsystem `local.rmacdp.app`, category `viewer`. The milestones overlap, so read `picture` for the total. The gap from `pageLoad` to `connected` includes the viewer loading, any credential prompt and macOS session startup. No passwords, account names or desktop content appear in the timing line.

## Build from source

Install the Xcode Command Line Tools with `xcode-select --install`, then run:

```bash
git clone https://github.com/LaganYT/RmacDP.git
cd RmacDP
bash build-app.sh
open "dist/RmacDP.app"
```

The first build downloads a pinned Node.js archive and verifies its SHA-256 checksum. For an offline build using your own Node.js, run `bash build-app.sh --system-node`. Running the offline tests also requires Node.js.

No paid Apple developer account is required. Builds use ad hoc signing by default. To reuse a local code-signing identity, run `bash signing-identity.sh save "Your Certificate Name"` before building. macOS may ask for Accessibility approval again after an upgrade.

## Using the viewer

RmacDP uses WebKit’s native decompressor for RGB555 (Thousands), 16-gray, halftone and standard zlib rectangles at any resolution. On systems without native deflate support the same formats use the JavaScript decoder.

For **1366×768** or another size, choose **Settings → Prefer 16-bit color at all resolutions** before connecting to request Thousands. This can cause visible banding. The server chooses the actual encoding. Leaving this option off keeps the existing defaults, with Thousands for one fixed 1920×1080 desktop and Adaptive elsewhere. Adaptive MVS frames still use the MVS decoder.

With **Settings → Forward system shortcuts** enabled, click inside the viewer. RmacDP forwards combinations of Command, Option, Control and Shift using the physical keys on a US ANSI keyboard. Plain typing stays with the viewer’s text input. Quit (⌘Q) and Disconnect Viewers (⌘⇧D) stay local.

Hold **⌘** or **⌥** and tap **Tab** to cycle through remote apps. Add **Shift** to go backwards. Release the modifier to select an app. Use **Control-Tab** for tabs within apps that support it.

- **F1–F12** go to the focused viewer with shortcut forwarding enabled. Brightness, playback and volume stay local. If your top row controls those features, hold **Fn** while pressing a function key.
- **Connecting** shows the account and current step. Cancel stops the connection attempt. During sign-out, **Hide** returns to the launcher while RmacDP continues checking whether logout finished.
- **View Only:** Blocks your mouse and keyboard in the viewer so a stray click can't interfere with a running macro. The macro keeps its own input. **Take Control** turns your input back on. RmacDP remembers the choice.
- **Remote pointer:** The viewer draws the second account's own pointer, including moves a macro makes there. It's hidden while your mouse is over the picture and in control. This needs the logout agent from **Set Up Logout**. Without it, the pointer only follows moves made through the viewer.
- **Pause Video:** Stops video updates to save CPU/GPU while macro inputs keep running in the background. Pausing also switches the viewer to view-only so accidental clicks don't hit the remote screen; clicking **Resume Video** restores control.
- **Saved password:** Your second account's password is encrypted at rest with AES-256-GCM (bound to your Mac and user account, `0600`, no Keychain popups) in `~/Library/Application Support/RmacDP Experimental/passwords.json`. Viewing or unlocking the password field requires Touch ID or your macOS login password.
- **Disconnect Viewers** (`⌘⇧D`): Closes the viewers. With **Log the account out when the viewer closes** enabled, RmacDP requests a normal macOS logout and checks whether it finished. Unsaved work or a confirmation dialog can delay logout.

## Automatic logout helper

Set this up before you rely on RmacDP. Without it, signing the second account out while its Screen Sharing display is attached can freeze your built-in screen. The agent removes that display first. The helper can also request a normal logout. It asks regular apps to quit gracefully and force-closes stubborn apps after a short wait so logout doesn’t stall.

1. Select the second account in the launcher. Click **Set Up Logout** and approve the macOS administrator prompt. This installs a system helper and a background agent for that account.
2. Sign in directly to the second account. Click **Check Permission** and allow System Events. If you chose **Later**, click **Finish Setup** in the menu bar. If access was denied, choose **Open Automation** and enable System Events under **RmacDP Logout Agent**.
3. Save your work, log out of the second account and return to the launcher. **Logout Ready** means the agent last reported permission. **Check Logout** means it hasn’t been verified. **Allow Logout** means access was denied.
4. Disconnecting keeps the account signed in by default. To sign it out when the viewer closes, click **Logout Off** and choose **Turn On**.
5. Use **Repair Setup** if files are missing or to install a newer logout agent. Updating the viewer alone leaves the installed agent in place. All configured accounts share the agent. If setup names an account that still has the old agent loaded, save its work, sign out of that account (switching users is insufficient), then retry setup. The new agent starts at the next sign-in. Check permission again if macOS asks.

For a manual install from the source folder, replace `SHORT_NAME` below with the second account’s short name and follow steps 2 and 3.

```bash
bash build-logout-agent.sh
sudo bash install-logout-helper.sh --agent SHORT_NAME "$PWD/RmacDP Logout Agent.app"
```

To uninstall the helper later (replace `SHORT_NAME` with the second account's short name):
```bash
sudo rm -f /usr/local/libexec/rmacdp-logout /etc/sudoers.d/rmacdp-logout
sudo rm -rf /usr/local/libexec/rmacdp-logout-agent "/Library/Application Support/RmacDP"
sudo rm -f "/Users/SHORT_NAME/Library/LaunchAgents/local.rmacdp.logout-agent.plist"
```

## Notes & current limits

- **1 additional desktop for now:** RmacDP currently supports 1 extra macOS desktop at a time.
- **Running Roblox on both accounts:** macOS's shared `/Applications/Roblox.app` blocks a second user from launching it at the same time. A separate copy in the second account also blocked simultaneous launches in testing.

## Safety & troubleshooting

- **Built-in display guard:** RmacDP watches your Mac's built-in screen and automatically disconnects if macOS tries to deactivate it.
- **Memory pressure:** If macOS hits critical memory pressure, RmacDP disconnects viewers automatically to keep your Mac responsive.
- **Screen frozen after the second account signed out:** Wait a minute. macOS stopped sending frames to the built-in display, and RmacDP tries to bring them back with a brief mode change. If that doesn't work, hold the power button to restart. Turning the display off and on doesn't help. To avoid this, sign the account out with **Disconnect** instead of its Apple menu. Check that the launcher says **Logout Ready** before you connect again.
- **High CPU use by `audiomxd` or `launchd` after the second account signed out:** macOS still lists that account as the one using the screen, so its audio service keeps retrying a closed session. Restart your Mac to clear it. Restarting the audio service doesn't help. To avoid it, leave **Log the account out when the viewer closes** off. Reconnecting to a signed-in account also signs it out first, after asking you, which closes its apps. If a macro is running there, keep the viewer open and use **Pause Video** instead of disconnecting.
- **Windows stuck at the top left after disconnect:** macOS removed the Screen Sharing display and left your account's display configuration out of date. RmacDP checks for this for 45 seconds after a viewer closes and fixes it with a brief mode change, which can flicker. If windows are still stuck, pick another resolution in **System Settings → Displays** and switch back. You don't need to restart.
- **Natro Macro note:** Natro Macro is Windows/AutoHotkey-only — use a macOS-compatible macro inside the second desktop.

## Development & tests

Run the full offline test suite (Swift typecheck, display guard, JS syntax, vendor tests, and unit tests):

```bash
bash Tests/check-offline.sh
```

### Video diagnostics

After building, run `node Tests/Benchmarks/native-viewer.mjs` to send synthetic frames through the packaged RFB parser, WebKit decompressor and canvas in a hidden window. It uses a temporary loopback relay and never signs into another account.

Run `swift Tests/native-video-probe.swift` to check hardware HEVC support and the WebKit codec configuration on this Mac. The embedded relay has no UDP media channels, so this probe does not enable High Performance mode. Adaptive quality uses MVS. The single fixed 1080p preset prefers RGB555 pixels compressed with zlib.

Run `node Tests/Benchmarks/native-inflate.mjs` to compare the viewer inflater with native zlib on synthetic desktop, gradient and noise frames at every fixed resolution in the launcher. It tests the Thousands format at each size without changing the viewer’s color defaults. The benchmark excludes network, interprocess transfer, pixel conversion and display costs. The viewer keeps a separate compression dictionary for each encoding across successive rectangles.

Built on [noVNC-ARD](https://github.com/peetinc/noVNC-ARD) and Apple's [Screen Sharing virtual display](https://support.apple.com/guide/remote-desktop/apd4f46319e/mac) support.
