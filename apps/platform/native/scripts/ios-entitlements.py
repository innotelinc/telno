#!/usr/bin/env python3
"""Make the push entitlement part of the archive, and prove it reached the .ipa.

Why this exists
---------------
`CODE_SIGN_ENTITLEMENTS` is set on the App target, but the archive used to be
built with `CODE_SIGNING_ALLOWED=NO`, because a team with no registered devices
cannot get a development profile. Xcode writes the expanded entitlements only
while it signs, so an unsigned archive carried none, and `-exportArchive`
re-signed the shipped app with whatever it found — nothing — leaving no
`aps-environment`. The archive is now signed ad hoc (`CODE_SIGN_IDENTITY=-`),
which needs no certificate or profile but does produce the entitlement, and the
`production` mode below is the entitlements file that signing uses.

The result is silent: the app installs, the web view loads, the call bridge
exists, and PushKit simply never calls its delegate, so the console waits
forever for "Apple to issue this phone a push token". Build 26 of Telno SCIF
shipped exactly that way: the profile granted `aps-environment=production` and
the binary's signature did not have it.

So this writes the xcent into the archive before export, and `check` reads the
entitlements back out of the shipped Mach-O signature afterwards. The check is
the point: a build whose call bridge cannot receive a call should fail here, on
a runner, rather than on a phone.

Usage:
  ios-entitlements.py production <out.plist>   # CODE_SIGN_ENTITLEMENTS for the release archive
  ios-entitlements.py xcent <App.app in the archive> <team-id> <bundle-id>
  ios-entitlements.py check <build/ipa/App.ipa>
"""

from __future__ import annotations

import os
import plistlib
import struct
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(HERE, "..", "scif", "App.entitlements")


def production(out_path: str) -> int:
    """The entitlements a Release/archive build signs with.

    `scif/App.entitlements` says `development`, which is what a project template
    ships and what a debug build would want. This build only ever goes to App
    Store Connect, whose profile grants `production`, and signing the archive
    with anything else is the mismatch APNs rejects.
    """
    parent = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(parent, exist_ok=True)
    with open(out_path, "wb") as handle:
        plistlib.dump({"aps-environment": "production"}, handle)
    print(f"wrote {out_path}: aps-environment=production")
    return 0


def xcent(app_path: str, team: str, bundle: str) -> int:
    if not os.path.isdir(app_path):
        print(f"no app bundle at {app_path}", file=sys.stderr)
        return 1
    with open(SOURCE, "rb") as handle:
        entitlements = plistlib.load(handle)

    # What the App Store profile grants, with this build's identifiers. Values
    # are concrete here: an "expanded" xcent has no build-setting substitutions
    # left in it, and the export signs the app with exactly this.
    entitlements["aps-environment"] = "production"
    entitlements["application-identifier"] = f"{team}.{bundle}"
    entitlements["com.apple.developer.team-identifier"] = team
    entitlements["keychain-access-groups"] = [f"{team}.*"]
    entitlements["beta-reports-active"] = True
    entitlements["get-task-allow"] = False

    out = os.path.join(app_path, "archived-expanded-entitlements.xcent")
    with open(out, "wb") as handle:
        plistlib.dump(entitlements, handle)
    print(f"wrote {out}")
    for key in sorted(entitlements):
        print(f"  {key} = {entitlements[key]}")
    return 0


def _entitlements_of(macho: bytes) -> dict | None:
    """The entitlements plist from a Mach-O's code signature, or None."""
    magic = struct.unpack(">I", macho[:4])[0]
    slice_data = macho
    if magic == 0xCAFEBABE:  # fat
        count = struct.unpack(">I", macho[4:8])[0]
        # Each fat_arch is 20 bytes; take the first slice.
        offset, size = struct.unpack(">II", macho[8 + 8 : 8 + 16])
        slice_data = macho[offset : offset + size]

    if len(slice_data) < 32:
        return None
    magic = struct.unpack("<I", slice_data[:4])[0]
    if magic == 0xFEEDFACF:
        ncmds = struct.unpack("<I", slice_data[16:20])[0]
        cursor = 32
    elif magic == 0xFEEDFACE:
        ncmds = struct.unpack("<I", slice_data[16:20])[0]
        cursor = 28
    else:
        return None

    for _ in range(ncmds):
        cmd, size = struct.unpack("<II", slice_data[cursor : cursor + 8])
        if cmd == 0x1D:  # LC_CODE_SIGNATURE
            cs_off, cs_size = struct.unpack("<II", slice_data[cursor + 8 : cursor + 16])
            blob = slice_data[cs_off : cs_off + cs_size]
            _, _, count = struct.unpack(">III", blob[:12])
            for index in range(count):
                slot_type, slot_off = struct.unpack(
                    ">II", blob[12 + index * 8 : 20 + index * 8]
                )
                if slot_type != 5:  # CSSLOT_ENTITLEMENTS
                    continue
                _, length = struct.unpack(">II", blob[slot_off : slot_off + 8])
                text = blob[slot_off + 8 : slot_off + length].rstrip(b"\0")
                return plistlib.loads(text)
        cursor += size
    return None


def check(ipa: str) -> int:
    if not os.path.isfile(ipa):
        print(f"no .ipa at {ipa}", file=sys.stderr)
        return 1
    with zipfile.ZipFile(ipa) as archive:
        info = plistlib.loads(archive.read("Payload/App.app/Info.plist"))
        executable = info.get("CFBundleExecutable", "App")
        macho = archive.read(f"Payload/App.app/{executable}")
        profile_name = "Payload/App.app/embedded.mobileprovision"
        profile = None
        if profile_name in archive.namelist():
            raw = archive.read(profile_name)
            start = raw.find(b"<?xml")
            end = raw.find(b"</plist>")
            if start != -1 and end != -1:
                profile = plistlib.loads(raw[start : end + 8])

    entitlements = _entitlements_of(macho)
    if entitlements is None:
        print("no code-signature entitlements found in the app binary", file=sys.stderr)
        return 1

    print(f"{ipa}: {info.get('CFBundleIdentifier')} "
          f"{info.get('CFBundleShortVersionString')} ({info.get('CFBundleVersion')})")
    for key in sorted(entitlements):
        print(f"  {key} = {entitlements[key]}")

    granted = (profile or {}).get("Entitlements", {}).get("aps-environment")
    shipped = entitlements.get("aps-environment")
    if not shipped:
        print(
            "FAIL: the binary has no aps-environment entitlement, so PushKit will "
            "never issue this app a VoIP token — the app installs and can never be "
            f"rung. The profile grants {granted!r}, so the archive lost it: the "
            "export signed an unsigned archive that carried no entitlements.",
            file=sys.stderr,
        )
        return 1
    if granted and shipped != granted:
        print(
            f"FAIL: the binary is {shipped!r} but the profile is {granted!r}; "
            "APNs will reject the token it does get.",
            file=sys.stderr,
        )
        return 1
    print(f"push entitlement present: aps-environment={shipped}")
    return 0


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "production":
        return production(argv[2])
    if len(argv) == 5 and argv[1] == "xcent":
        return xcent(argv[2], argv[3], argv[4])
    if len(argv) == 3 and argv[1] == "check":
        return check(argv[2])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
