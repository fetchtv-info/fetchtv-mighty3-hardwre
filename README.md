# HDFetchRun

I made a PVR. I didn't mean to. I got carried away a bit. Check it out. It runs on your old FetchTV Mighty M616T
without using any FetchTV resources.

[Here](HDFetchRun) it is.

# Fetch TV Mighty (Hybroad M616T & M605T) — hardware notes

This is what started it all.
Notes from reverse-engineering retail **Fetch TV Mighty** set-top boxes, built by
**Hybroad**. 

Devices used to form the basis of these documents:

| Box | Manufacturer | Model | SoC | Bootloader | Firmware | Kernel |
|---|---|---|---|---|---|---|
| Mighty 3 | Hybroad | M616T | Broadcom BCM7252S | BOLT 1.29 | 3.7.12096 | 4.1.2.0 |
| Mighty 2 | Hybroad | M605T | Broadcom BCM7231B1 | CFE 3.9.689 | 3.7.8867 | 2.6.37 |

All notes are relevant to the M616T unless stated otherwise.

These notes cover the hardware and firmware surface only. They do not describe
any vendor service, account system or online API — everything documented here
works with the box off the network.

## AI Use Statement
This work has been largely created using AI tooling with Human editing and oversight. Take this into consideration when using this information. 

## What is here

| Document | Contents |
|---|---|
| [docs/01-M616T-boot-and-bolt.md](docs/01-M616T-boot-and-bolt.md) | Mighty3 Serial console pinout, boot chain, reaching the BOLT bootloader, its command surface, unsigned payload execution, kernel command-line handling, dumping flash |
| [docs/01-M605T-boot-and-cfe.md](docs/01-M605T-boot-and-cfe.md) | Mighty2 CFE Notes from reverse engineering the binary |
| [docs/02-storage-and-integrity.md](docs/02-storage-and-integrity.md) | eMMC partition map with offsets and mount points, boot partitions and RPMB, which regions are signature-verified and which are not, the SATA disk and its contents |
| [docs/03-on-box-functions.md](docs/03-on-box-functions.md) | Binaries, the native `Ag_*` JavaScript surface, DVB tuner and EIT, recorder, playback, file I/O, remote key codes, clock and networking quirks — each marked tested or untested |
| [tools/UART Console/bolt_console.py](tools/UART%20Console/bolt_console.py) | Commented Python example: interrupts the autoboot, unlocks the prompt, hands over a console |
| [tools/Network Injects/fetch_inject.py](tools/Network%20Injects/fetch_inject.py) | Sends selected javascript pages to the STB via HTTPS (MITM). |
| [tools/Network Injects/payload_readini.js](tools/Network%20Injects/payload_readini.js) | Reads the yx_config_user.ini from the STB |
| [tools/Network Injects/payload_persist.js](tools/Network%20Injects/payload_persist.js) | Installs helper scripts for remote dev access without BOLT bootloader access |

## Little Projects
| Name | Description |
|---|---|
| PVR-Proof_of_concept | First run at exploring the native non-Fetch harness provided by the on-box tools via Hybroad and/or Broadcom |
| [HDFetchRun](HDFetchRun/README.md) | Stream Digital Broadcast TV (up to three unique streams, multiple simultaneous viewers) for Jellyfin and VLC. |

## Verification labels

Claims are labelled so you can tell what was reproduced from what was merely
reported:

- **verified** / **works** — reproduced on hardware, output captured
- **reported** — documented elsewhere or printed by the device, not independently reproduced
- **untested** / **present** — the thing exists, but was not exercised
- **dead** — callable and present, but not wired up on this build

Anything not labelled is a description of what the device printed.

## Quick summary

- The debug header is **3.3 V TTL at 115200 8-N-1** despite being silkscreened
  "RS232".
- Secure boot is enabled and JTAG is fused off, but the loader (`BOLT`) executes
  unsigned code from RAM, and its interrupt window is event-driven, not timed.
- The rootfs is a plain ext4 partition with **no boot-time signature check** —
  the vendor only checksums two library directories. The kernel is a signed
  container and will not boot unsigned.
- Nothing on the eMMC or the disk is encrypted at rest. Subscription recordings
  are CA-scrambled inside an otherwise ordinary MPEG-TS; free-to-air recordings
  are clear.
- The box has a fully functional local DVB-T tuner, recorder and player reachable
  from the UI's own JavaScript with no vendor service involved.

## Cautions

- `secureload -verify` against a partition that is not a signed container
  **wedges the bootloader** — power-cycle only.
- Writing the eMMC boot partitions is the one operation that bricks the box
  permanently.
- Some payloads here take the application down and produce a watchdog reboot
  loop. Read document 03's probing advice before calling unknown natives.

## Not covered

Vendor services, account/activation state, remote UI delivery, and anything
requiring the box to be online.

## Licence

MIT — see [LICENSE](LICENSE).

No affiliation with Fetch TV, Hybroad or Broadcom. Product names are used only
to identify the hardware.
