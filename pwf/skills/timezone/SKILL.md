---
name: timezone
description: Set the time zone Pi Workforce shows and runs commands in. Use when the user asks to change, pick, set, fix or clear their time zone, or says the times shown or command clocks are wrong. Writes one validated IANA zone name to `.pi/workforce/timezone`.
---

# Time zone

The project's time zone lives in one file, `.pi/workforce/timezone`, as one IANA zone name
(`America/New_York`, `Europe/Berlin`, `UTC`). The Workforce extension reads that file before
each shell command and sets `TZ` for that command unless the command already sets its own.

Step 3 writes only a zone that the host's zone database holds. Do not test a name with `date`: with
`TZ=Nonsense/Zone` it shows the time in UTC and exits 0, which looks like a working setting and is not.

## Steps

1. **Show.** Read the project zone and the machine's own zone, and compare:

   ```bash
   cd "${PI_WORKFORCE_PROJECT_DIR:-$PWD}"
   cat .pi/workforce/timezone 2>/dev/null || echo "zone: unset"
   date +%Z; date +%z
   ```

   If the file is unset and the machine's zone is already the zone the user wants, say so and
   stop. A needless setting is a second copy of a fact that already lives in the system.

2. **Ask once.** One `question` call, header `Time zone`, question *Which time zone should Pi
   Workforce use?* Offer the machine's zone first, labelled `(current)`, and say in the
   question body that any IANA zone name is accepted (`America/New_York`, `Europe/Berlin`) and
   that **none** removes the setting.

3. **Apply.** Validate the name, write the one file, then read it back. For **none**, remove the
   file. The name counts when the host's zone database has a zone file of that name:

   ```bash
   F="${PI_WORKFORCE_PROJECT_DIR:-$PWD}/.pi/workforce/timezone"; L=; for p in "${F%/*/*}" "${F%/*}" "$F"; do [ -L "$p" ] && L=$p; done
   ZONE='America/New_York'; K=
   for d in "${TZDIR:-/usr/share/zoneinfo}" /etc/zoneinfo /usr/share/lib/zoneinfo; do [ "$(head -c 4 "$d/$ZONE" 2>/dev/null)" = TZif ] && K=1; done
   case "$ZONE" in *[!A-Za-z0-9_+/-]*) K=;; esac
   if [ -n "$L" ]; then echo "stop: $L is a link; nothing written"
   elif [ -z "$K" ]; then echo "unknown zone: $ZONE; nothing written"; else
     mkdir -p "${F%/*}"; printf '%s\n' "$ZONE" > "$F"
   fi
   ```

   `unknown zone` for a name that is right means that this host has no zone database (often a package
   named `tzdata`), and then `TZ` does nothing here: tell the user.

   For **none**:

   ```bash
   F="${PI_WORKFORCE_PROJECT_DIR:-$PWD}/.pi/workforce/timezone"; L=; for p in "${F%/*/*}" "${F%/*}"; do [ -L "$p" ] && L=$p; done
   if [ -n "$L" ]; then echo "stop: $L is a link; nothing deleted"; else
     rm -f "$F"
   fi
   ```

   After a `stop:` line save nothing under `.pi`, do no later step, and tell the user which folder is
   a link.

4. **Report the receipt.** Quote the file's contents after the change and the output of
   `date +%Z`, not a summary of them. Say plainly that the zone applies to commands run after
   the write in this project.

## What it changes

One validated zone file, `.pi/workforce/timezone`. Removing it leaves the rest of the project
configuration untouched and falls back to the machine's zone.

## Host adaptation

OpenCode used `opencode service set env TZ` for a machine-wide background service. Pi has no
background service to edit, so the project-local file follows the source's own project
timezone mechanism: the extension injects `TZ` into shell calls that do not set it.
