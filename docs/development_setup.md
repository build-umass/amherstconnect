# Amherst Connect development setup

This guide describes development without Firebase Admin credentials. The Android development build was refreshed on November 1, 2026. Feature gaps listed below are current product limitations, not setup failures. The mobile app still requires the client values in `apps/mobile/.env`.

## Prerequisites

- Git
- Node.js 24 and npm 11 (older Node versions can't run the TypeScript tests; Expo SDK 58 needs at least 22.13)
- Java 21 for the local Firestore Emulator
- Docker Desktop for the verified local Supabase workflow
- Android Studio with the Android SDK, platform tools, and an emulator using a Google Play system image
- macOS and Xcode 26.4 or newer only if you need to run the iOS simulator

Expo Go is not supported because the application uses native modules. Use the Amherst Connect Expo development build.

## Current ownership and service constraints

- The Expo project belongs to the `amherstconnect` organization. Kushagra Aitha is an Owner.
- Kushagra has Owner access to the `amherst-connect` Firebase/Google Cloud project and Admin access to the GitHub repository.
- Firebase is on the Spark plan, and the Google Cloud project has no billing account attached.
- Firebase Storage is initialized by the app but is not currently usable under this configuration. Storage-dependent features are not part of the verified mobile workflow.
- Mobile `.env` values exist outside version control and must be obtained securely from the Project Lead.
- Firebase Admin credentials are not available to normal developers and are not required to run the mobile app, the server health endpoint, or the verification suite.

## Clone the development branch

```bash
git clone https://github.com/build-umass/amherstconnect.git
cd amherstconnect
git checkout dev
git pull --ff-only origin dev
```

## Install dependencies

Use clean installs from the committed lockfiles:

```bash
npm ci
npm --prefix apps/mobile ci
npm --prefix server ci
```

The root installation provides Firestore Emulator testing tools. Mobile and server dependencies are installed independently.

## Mobile environment

Copy the committed variable-name template:

```bash
cp .env.example apps/mobile/.env
```

Obtain the actual development values securely from the current Technical Lead. Never paste credentials into issues, pull requests, chat channels, documentation, screenshots, or committed files. Never commit `apps/mobile/.env`.

The required mobile variable names are:

- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_STORAGE_BUCKET`
- `FIREBASE_MESSAGING_SENDER_ID`
- `FIREBASE_APP_ID`
- `GOOGLE_MAPS_API_KEY`
- `GOOGLE_WEB_CLIENT_ID`
- `GOOGLE_IOS_CLIENT_ID`
- `GOOGLE_ANDROID_CLIENT_ID`
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`

These Firebase client values identify the mobile project but should still be distributed through the team's approved secure channel. Platform API restrictions must remain configured in Google Cloud.

The Supabase values are public client configuration; the committed `.env.example` leaves them blank. Use a Supabase publishable key, or a legacy `anon` key, and never use a `service_role` or `sb_secret_` key in the mobile app. The app reads these values from Expo config and creates its shared Supabase client only when `getSupabase()` is first called. Current mobile sign-in, profiles, and the event feed use Supabase. Legacy Firebase server routes still use Firebase credentials. Run the focused client tests with `npm --prefix apps/mobile test`; `npm run verify` includes them.

## Verify hosted sign-in before beta

Allow `amherstconnect://auth/callback` in the hosted Supabase Auth redirect list
and confirm the Google provider configuration if Google sign-in is offered.
Verify sender setup and delivery in the hosted environment using a fresh test
account. Request confirmation or recovery from the installed app and open the
newest link on that same installation so its PKCE verifier is available. Check
confirmation, recovery, Google return, and session restoration on the beta
build. Local Supabase email and mocked callbacks do not verify hosted delivery.

Use fresh Supabase registration for the clean cutover. Existing Firebase
accounts, passwords, and sessions are not copied.

## Android Studio and emulator

1. Install Android Studio and its Android SDK/platform tools.
2. Make the Android SDK tools available to Expo and your shell:

   **macOS (`zsh`)** — add these lines to `~/.zshrc`, then open a new terminal:

   ```bash
   export ANDROID_HOME="$HOME/Library/Android/sdk"
   export PATH="$PATH:$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools"
   ```

   **Windows** — in **System Properties → Environment Variables**, create
   `ANDROID_HOME` with value `%LOCALAPPDATA%\Android\Sdk`, then add these two
   entries to the user `Path`:

   ```text
   %ANDROID_HOME%\platform-tools
   %ANDROID_HOME%\emulator
   ```

3. In Device Manager, create an Android virtual device with a Google Play system image. An AOSP-only image does not include the Google Play services needed by Maps.
4. Start the emulator and confirm that `adb devices` lists one device with status `device`. If `adb` is not found, reopen the terminal after setting the paths above.
5. Obtain the verified Amherst Connect development APK recorded below. The APK is not committed to Git. Use the EAS artifact link while it is active, or obtain the saved, checksum-verified APK from the Project Lead. Expiration of the EAS link does not invalidate or disable an APK that was already downloaded. A replacement build is required only if the verified APK was not retained, is incompatible, or native dependencies/native configuration changed.
6. Install it by dragging the APK onto the running emulator, or run `adb install -r path/to/amherst-connect-development.apk`.

Do not substitute Expo Go for the development build.

### Verified Android development APK

This replacement uses Expo 58.0.22 and React Native 0.88.1. Install it after
pulling the merged patch alignment; native dependencies changed, so updating
JavaScript through Metro alone does not update the installed native app.
Expo Go is not supported.

| Field | Verified value |
|---|---|
| EAS build | [`af68ea1f-85a5-4a25-b8bf-6f98a703afea`](https://expo.dev/accounts/amherstconnect/projects/amherstconnect/builds/af68ea1f-85a5-4a25-b8bf-6f98a703afea) |
| APK | [Download the signed development APK](https://expo.dev/artifacts/eas/OpuDnknd8ae0XNQNa9uraY1SedG8ebwyMTjPEOrUWWY.apk) (temporary EAS artifact link) |
| Downloaded filename | `amherst-connect-development-8f49727-patch-af68ea1f.apk` |
| EAS-recorded Git base | `8f49727cd4ca79dab9fe5527a885256e2574bf65` |
| Build contents | Git base above plus the four-package Expo patch alignment on `fix/expo-patch-alignment`, uncommitted when submitted |
| Mobile lockfile SHA-256 | `5eed57e4a97246bdad0e435d8253cc803ffc29fe5cba99b60eda9b800517baf4` |
| Created | `2026-11-01T04:18:57.720Z` |
| Completed | `2026-11-01T04:31:19.161Z` |
| Artifact expiration | `2026-11-15T04:18:57.788Z` |
| APK SHA-256 | `c099df560b5a8a9f482ac7e23c8eb007ed6e28340c46c13fbaa8f183c25125c9` |
| Size | `225,609,659` bytes |

The Git base alone does not contain the dependency update. The lockfile checksum
identifies the exact dependency snapshot included in this build and committed
with this guide.

Runtime verification on November 1, 2026 used an isolated Android API 37 emulator
and an iOS 27.2 simulator with Xcode 27.2. Both replacement apps start, connect
to Metro, and complete fresh Firebase email/password login with profile loading.
Home, Event Details, Map, Deals, Profile, Settings, and ordinary Back
navigation were checked. iOS was inspected visually; Android checks exercised
the running native navigation and map-camera APIs, not mocked components.
An Android upgrade with `adb install -r` also retained the existing login in a
read-only copy of the saved emulator. Original sessions were left untouched.

These checks cover startup and navigation, not completeness of product features.
Home retains existing test data, Map retains hardcoded events, Deals shows five
prototype deals. Google login, recovery, push
delivery, and physical-device behavior were not verified.

The signing certificate matches the previous verified development APK.
From the repository root, install the replacement without clearing app data:

```sh
adb install -r path/to/amherst-connect-development-8f49727-patch-af68ea1f.apk
```

Replace the example path with your download location. The command also works
in Windows PowerShell. If Android asks for local-network access, allow it so the
development client can connect to Metro.

The EAS artifact link expires on November 15, 2026 at 04:18:57 UTC. Expiration
of the link does not disable a downloaded APK. The Project Lead may continue
distributing the saved file after checking its SHA-256 against the table.
Keep a copy in a persistent team-controlled location; the APK is not committed.

## Start the mobile app

With the emulator running and the development build installed:

```bash
cd apps/mobile
npx expo start --dev-client
```

Press `a` to open Android. Restart Metro with `--clear` after changing environment values. A new native development build is required after changing native dependencies or native configuration.

## Rebuild and run iOS after native dependency changes

On a Mac with full Xcode installed, open Xcode once to finish setup and install
an iOS Simulator runtime. Command Line Tools alone are insufficient. Confirm
`xcodebuild -version` and `xcrun simctl list devices available` work before building.
Keep your existing private `apps/mobile/.env` in place. Preserve any custom native
changes before regenerating the local project.

From the repository root after pulling the merged `dev`:

```bash
npm --prefix apps/mobile ci
cd apps/mobile
npx expo prebuild --platform ios
npx expo run:ios
```

Prebuild refreshes the generated iOS project for the installed dependencies. The
run command rebuilds and installs the development app and starts Metro. A local
simulator build does not require EAS internal-distribution signing credentials. Generated
`ios/` files are ignored by Git. If you maintain custom native changes, preserve
them before regenerating a native project; do not blindly delete the directory.
For an already installed, compatible rebuild, start Metro with
`npx expo start --dev-client` and press `i`.

On November 1, 2026, the replacement simulator app was rebuilt with Xcode 27.2,
iOS 27.2, CocoaPods, and local ad-hoc simulator signing. It starts, connects to
Metro, restores the existing Firebase session, and opens the main screens.
Fresh Firebase email/password login, profile loading, main-screen navigation,
and Back navigation were verified. Use normal simulator signing; disabling
signing can cause Expo Keychain entitlement warnings.
Physical-device signing, TestFlight, and App Store distribution were not tested.
No Apple signing credentials were created or changed.

## Run the server without Firebase Admin credentials

The server can start without Firebase administrator credentials:

```bash
cd server
npm start
```

`GET http://localhost:3000/health` returns `200`. Firebase-dependent API routes return a controlled `503 FIREBASE_UNAVAILABLE` response, and Firebase background jobs remain disabled.

The Firebase-dependent routes require Firebase Admin credentials. Service-account private keys grant broad administrative access and must not be distributed to every developer. Only an explicitly authorized backend operator should obtain a key from the Project Lead through the approved secret-management process, store it outside version control, and configure `server/.env` from `server/.env.example`. Never commit or paste service-account JSON.

When a valid authorized service-account file is configured, the existing authenticated routes and Firebase background services initialize normally.

## Verification

Run the complete verification without Firebase Admin credentials from the repository root:

```bash
npm run verify
```

This runs Firestore security-rule emulator tests, mobile Supabase client tests, the Expo SDK dependency compatibility check, mobile TypeScript, server syntax checks, and server tests. It requires Java 21 but does not require Firebase credentials or mobile `.env` values.

Native bundle exports can be checked separately.

**macOS/Linux:**

```bash
cd apps/mobile
npx expo export --platform ios --output-dir /tmp/amherst-connect-ios
npx expo export --platform android --output-dir /tmp/amherst-connect-android
```

**Windows PowerShell:**

```powershell
cd apps/mobile
npx expo export --platform ios --output-dir "$env:TEMP\amherst-connect-ios"
npx expo export --platform android --output-dir "$env:TEMP\amherst-connect-android"
```

## Local Supabase development

Docker Desktop is the verified default. Start it before continuing. On Linux,
start the Docker service. The same commands work in Windows PowerShell.

Run every command below from the repository root. The repository uses its
pinned Supabase CLI through `npx`. Cloud credentials, Dashboard access, and
remote project linking are not required for this local workflow.

### Start, reset, and verify

Start the local stack and check its status:

```bash
npx supabase start
npx supabase status
```

Reset the local database:

```bash
npx supabase db reset --local
```

**Warning:** this deletes all local database data, then reapplies the migrations
and reloads the seed data.

Check the generated seed, run the database tests, and lint the project-owned
`public` schema:

```bash
npm run db:seed:check
npx supabase test db --local
npx supabase db lint --local --schema public --fail-on error
```

Stop the local stack when finished:

```bash
npx supabase stop
```

### Fake local accounts and seed data

The seed contains fictional users, organizations, events, categories,
occurrences, bookmarks, and RSVPs with stable relationships and fixed dates.
Public Amherst-area venue names are used for realistic testing.

Use password `password123` with any local test account:

- `seed.student1@example.test`
- `seed.student2@example.test`
- `seed.student3@example.test`
- `seed.faculty@example.test`
- `seed.alumni@example.test`
- `seed.resident@example.test`

These accounts exist only in local Supabase. Point the development build at the local Supabase URL reachable from the device to use them.

To change the seed, edit `supabase/scripts/seed-data.mjs`. Do not edit the
generated SQL directly. Regenerate and check it with:

```bash
npm run db:seed:generate
npm run db:seed:check
```

### Optional `just` shortcuts

The root `Justfile` is optional. Developers can always use the commands above.

| Shortcut | Command run |
|---|---|
| `just db-start` | `npx supabase start` |
| `just db-start-native` | `npx supabase start --runtime native` |
| `just db-reset` | `npx supabase db reset` |
| `just db-test` | `npx supabase test db` |
| `just seed` | `npm run db:seed:generate` |
| `just seed-check` | `npm run db:seed:check` |
| `just db-stop` | `npx supabase stop` |

### Troubleshooting the runtime

If Docker is unavailable and the native runtime is supported on your system,
start a new stack with `npx supabase start --runtime native`. The CLI remembers
the runtime used to create a stack. If it reports a runtime mismatch, keep using
that stack's original runtime instead of deleting the stack to switch runtimes.

Generated Supabase state is ignored by `supabase/.gitignore` and must not be
committed.

## Deploying database changes

Hosted dev migrations deploy from merged `dev` commits through the **Deploy
Supabase dev migrations** GitHub Action. A reviewer must approve the protected
`amherst-connect-dev-migrations` environment before anything is applied.

Before approving, wait for CI, review the pending SQL, and verify a backup is
available. Never reset or seed hosted dev. After deployment, confirm migration
history matches and test Home against hosted Supabase.

See [deployment setup and recovery](supabase_deployments.md) for required secrets,
approval configuration, failure handling and AC-141's remaining acceptance checks.

## Currently verified behavior

- Android development build installation and Metro connectivity
- Authentication state and user-profile loading
- Interest and notification-preference persistence
- Home, Event Details and Map events read from Supabase, with no mock data
- Map rendering, **View Event** and Event Details **View on Map**
- Deals UI
- Profile and Settings
- Server health endpoint without Firebase Admin credentials
- Controlled `503` responses when Firebase Admin is unavailable
- Firestore security rules through the local emulator

## Known incomplete features

- The local seed data uses some older category slugs. Hosted dev uses the agreed categories.
- Deals still uses prototype data.
- RSVP is deferred for the beta. Event Details can link to external registration.
- Hosted Auth and physical-device push require separate verification.
- Firebase Storage is unavailable on the current Spark/no-billing configuration.
- Web remains unsupported because the native map import has no web implementation.

Do not treat these product gaps as evidence that local installation failed.
