<picture>
  <source media="(prefers-color-scheme: dark)" srcset="Sources/Icons/RmacDPDark.png">
  <img alt="" width="96" src="Sources/Icons/RmacDPLight.png">
</picture>

# macRDP

Run a second macOS user account in a window on your Mac so your macro can run in the background while you use your main desktop normally.

macRDP is a fork of [RmacDP](https://github.com/Emanboiee/RmacDP) and used that name before v0.6.0. Its settings, saved passwords and background agent keep their old file names, so they carry over when you update.

macRDP connects to Apple's built-in Screen Sharing over `127.0.0.1` using a bundled `noVNC-ARD` viewer, and uses an input shield to keep macro events from the second account off your main desktop.

> [!WARNING]
> **macRDP is experimental.** It has only been tested on one Mac, with an M5 chip and macOS 27.3. Sessions of several hours are untested, and one person reported a crash after a few hours.
>
> macRDP uses Apple's Screen Sharing, which has macOS bugs that can affect your whole Mac. They happen when the second account signs out or its display goes away, so macRDP avoids both.
>
> - **Closing the viewer only hides it.** The second account stays signed in and its apps keep running.
> - **Don't sign the second account out. Restart your Mac instead.** Signing it out can freeze your screen, or leave an audio service (`audiomxd`) using most of a CPU core until you restart. One Mac crashed and restarted while this was happening.
> - **You can disconnect and connect again without restarting.** A small helper stays connected to the second account so macOS doesn't remove its display. If its connection drops, it joins again within seconds. If the helper itself stops, macRDP starts a new one, as long as you connected since you last opened macRDP and left it open. If it stops while macRDP is closed, restart your Mac before you connect again. Otherwise the picture mixes parts of your desktop with that account's. macRDP warns you before it connects like this.
> - **Stop any macro before you disconnect or quit macRDP.** macRDP is what sends its clicks and key presses to the second account. After you quit, they may land on your own desktop.
> - **Your screen may flicker if the second account's display goes away.** macRDP briefly changes the display mode to fix a bug that leaves new windows stuck in the wrong place.
> - **The size you choose applies at the account's first sign-in after a restart.** Connecting again keeps that size.

## Setup

The new build runs on Apple silicon with macOS 13.5 or later. It includes Node.js and the noVNC viewer. The older v0.1.1 download still needs a separate Node.js install.

1. Make a **Standard** account in **System Settings → Users & Groups**. If it has signed in since your Mac started, restart your Mac before you connect for the first time.
2. Open **macRDP**. The launcher shows the next setup step and checks again when you return from System Settings.
3. Choose **Grant Access** to enable Accessibility for macRDP. If the launcher asks, relaunch it to start the input shield.
4. Choose **Open Sharing** to turn on **Screen Sharing** and allow the second account.
5. Select the second account, enter its password, and choose **Connect**.
6. When the launcher asks, choose **Set Up Agent**. The [background agent](#background-agent) shows the second account's pointer and prevents a known screen freeze. If you can, do this before the first connection.

macOS controls permission prompts. Setup never installs the agent without asking. To update from 0.6.0 or later, disconnect, quit macRDP, replace the app and open it again. You don't need to restart if the second account's helper is still running. If you used an older build, save your work in the second account, quit that build, restart your Mac and open this one.

### Sign-in timing

After the first picture appears, hover over the launcher's connection status to see elapsed milliseconds from **Connect**. The same timing line appears in Console under subsystem `local.rmacdp.app`, category `viewer`. The milestones overlap, so read `picture` for the total. The gap from `pageLoad` to `connected` includes the viewer loading, any credential prompt and macOS session startup. No passwords, account names or desktop content appear in the timing line.

## Build from source

Install the Xcode Command Line Tools with `xcode-select --install`, then run:

```bash
git clone https://github.com/LaganYT/macRDP.git
cd macRDP
bash build-app.sh
open "dist/macRDP.app"
```

The first build downloads a pinned Node.js archive and verifies its SHA-256 checksum. For an offline build using your own Node.js, run `bash build-app.sh --system-node`. Running the offline tests also requires Node.js.

No paid Apple developer account is required. Builds use ad hoc signing by default. To reuse a local code-signing identity, run `bash signing-identity.sh save "Your Certificate Name"` before building. macOS may ask for Accessibility approval again after an upgrade.

## Using the viewer

macRDP uses WebKit’s native decompressor for RGB555 (Thousands), 16-gray, halftone and standard zlib rectangles at any resolution. On systems without native deflate support the same formats use the JavaScript decoder.

For **1366×768** or another size, choose **Settings → Prefer 16-bit color at all resolutions** before connecting to request Thousands. This can cause visible banding. The server chooses the actual encoding. Leaving this option off keeps the existing defaults, with Thousands for one fixed 1920×1080 desktop and Adaptive elsewhere. Adaptive MVS frames still use the MVS decoder.

With **Settings → Forward system shortcuts** enabled, click inside the viewer. macRDP forwards combinations of Command, Option, Control and Shift using the physical keys on a US ANSI keyboard. Plain typing stays with the viewer’s text input. Quit (⌘Q) and Disconnect (⌘⇧D) stay local.

Hold **⌘** or **⌥** and tap **Tab** to cycle through remote apps. Add **Shift** to go backwards. Release the modifier to select an app. Use **Control-Tab** for tabs within apps that support it.

- **F1–F12** go to the focused viewer with shortcut forwarding enabled. Brightness, playback and volume stay local. If your top row controls those features, hold **Fn** while pressing a function key.
- **Connecting** shows the account and current step. **Cancel** stops the connection attempt.
- **View Only:** Blocks your mouse and keyboard in the viewer so a stray click can't interfere with a running macro. The macro keeps its own input. **Take Control** turns your input back on. macRDP remembers the choice.
- **Remote pointer:** The viewer draws the second account's own pointer, including moves a macro makes there. It's hidden while your mouse is over the picture and in control. This needs the [background agent](#background-agent). Without it, the pointer only follows moves made through the viewer.
- **Pause Video:** Stops video updates to save CPU/GPU while macro inputs keep running in the background. Pausing also switches the viewer to view-only so accidental clicks don't hit the remote screen; clicking **Resume Video** restores control.
- **Saved password:** Your second account's password is encrypted at rest with AES-256-GCM (bound to your Mac and user account, `0600`, no Keychain popups) in `~/Library/Application Support/RmacDP Experimental/passwords.json`. Viewing or unlocking the password field requires Touch ID or your macOS login password.
- **Close:** Closing the viewer hides it. The macro keeps running, its input still reaches the second account, and macRDP stops the video to save CPU. Choose **Show** in the launcher to see it again. macRDP also stops the video while other windows cover the viewer completely.
- **Disconnect** (`⌘⇧D`): Closes the viewer and ends its connection. The account stays signed in, and the [helper](#staying-connected) keeps its display so you can connect again. Stop any macro there first. Quitting macRDP does the same and asks first.
- **Close the account's apps when I close its viewer:** Off by default, in **Settings**. The background agent asks the account's apps to quit and force-closes any still open after 5 seconds. **You lose unsaved work in apps it force-closes.** The account stays signed in.

## Staying connected

macOS removes the second account's display about 15 seconds after its last Screen Sharing connection closes, and only makes a new one when the account signs in again. When you connect after a restart, macRDP starts a helper that joins as one more viewer.

- It keeps running after you disconnect or quit macRDP. It uses about 50 MB of memory and almost no CPU.
- It never sends mouse or keyboard input, and it never asks for the picture.
- If Screen Sharing drops it, it joins again within 12 seconds, before macOS removes the display. It checks first that the account is still signed in.
- macRDP replaces a helper that stopped, also after you disconnect. That only works while macRDP stays open, and only for accounts you connected to since you opened it.
- It gets the account's password from macRDP when it starts, keeps it in memory so it can join again, and doesn't write it to disk.
- It ends when the second account signs out or your Mac restarts. It also ends if macRDP disconnects to protect your built-in display.
- It doesn't run when you type the password in the viewer instead of the launcher.

While the helper runs, macOS still shows the second account as being viewed.

## Background agent

The agent runs inside the second account. It does three things:

- It tells the viewer where that account's pointer is.
- It removes the Screen Sharing display if the account signs out by itself, which prevents the known screen freeze.
- It closes the account's apps when you ask macRDP to. It accepts that request only from the account that set it up.

To set it up, select the second account in the launcher, choose **Set Up Agent** and approve the macOS administrator prompt. It starts the next time that account signs in.

**Update Agent** means the installed agent is from an earlier version or was set up by another account. An agent can't be replaced while its account is signed in. Save your work, restart your Mac, and update it before you connect. The update also removes the sign-out helper that earlier versions installed.

For a manual install from the source folder, replace `SHORT_NAME` with the second account's short name:

```bash
bash build-logout-agent.sh
sudo bash install-agent.sh SHORT_NAME "$PWD/RmacDP Logout Agent.app"
```

The agent keeps its original file name, **RmacDP Logout Agent**, so that updates replace it. It no longer signs anything out.

To uninstall it, restart your Mac, then run these before the second account signs in. Replace `SHORT_NAME` first.

```bash
sudo rm -f /usr/local/libexec/rmacdp-logout /etc/sudoers.d/rmacdp-logout
sudo rm -rf /usr/local/libexec/rmacdp-logout-agent "/Library/Application Support/RmacDP"
sudo rm -f "/Users/SHORT_NAME/Library/LaunchAgents/local.rmacdp.logout-agent.plist"
```

## Notes & current limits

- **1 additional desktop for now:** macRDP currently supports 1 extra macOS desktop at a time.
- **Running Roblox on both accounts:** macOS's shared `/Applications/Roblox.app` blocks a second user from launching it at the same time. A separate copy in the second account also blocked simultaneous launches in testing.

## Safety & troubleshooting

- **Built-in display guard:** macRDP watches your Mac's built-in screen and automatically disconnects if macOS tries to deactivate it.
- **Memory pressure:** If macOS hits critical memory pressure, macRDP disconnects viewers automatically to keep your Mac responsive.
- **Screen frozen after the second account signed out:** Wait a minute. macOS stopped sending frames to the built-in display, and macRDP tries to bring them back with a brief mode change. If that doesn't work, hold the power button to restart. Turning the display off and on doesn't help. To avoid this, restart your Mac instead of signing the account out, and check that the launcher says **Agent Ready**.
- **High CPU use by `audiomxd` or `launchd` after the second account signed out:** macOS still lists that account as the one using the screen, so its audio service keeps retrying a closed session. Restart your Mac to clear it. Restarting the audio service doesn't help. To avoid it, restart your Mac instead of signing the account out.
- **Windows stuck in the wrong place after disconnect:** macOS removed the Screen Sharing display and left your account's display configuration out of date. macRDP checks for this for 45 seconds after you disconnect and fixes it with a brief mode change, which can flicker. If windows are still stuck, pick another resolution in **System Settings → Displays** and switch back. You don't need to restart.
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
