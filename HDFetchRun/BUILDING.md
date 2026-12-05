# Building HDFR

Two components, one build: a static Go daemon (`hdfrd`) and a C tuner sidecar (`hdpump`) linked
against the **target device's** glibc.

Everything below runs on Linux. On Windows, use WSL2 and run `.\build.ps1` (see the end).

## 1. Prerequisites

### Linux build host

Debian or Ubuntu (a VM is fine; keep the tree on the Linux filesystem):

```sh
sudo apt-get update
sudo apt-get install build-essential gcc-arm-linux-gnueabihf binutils-arm-linux-gnueabihf python3
```

On Fedora use `gcc-arm-linux-gnu` / `binutils-arm-linux-gnu` and set
`CROSS_COMPILE=arm-linux-gnu-`.

### Go

Go **1.21 or newer** (<https://go.dev/dl/>). Confirm:

```sh
python3 --version      # 3.8+ is fine, no third-party modules needed
arm-linux-gnueabihf-gcc --version
go version
```

### The device libraries

The sidecar links against the target's libc, so six files must come from a working box. They are
proprietary and are deliberately not in this repository. Copy them into `vendor/`:

**NOTE** Check you are copying the original file, then rename it. You might find 0-byte stub files, so check the size.

| original file | copy into vendor/ and rename |
|---|---|
| ld-2.18-2013.10.so | ld-linux-armhf.so.3 |
| libc-2.18-2013.10.so | libc.so.6 |
| libpthread-2.18-2013.10.so | libpthread.so.0 |
| libdl-2.18-2013.10.so | libdl.so.2 |
| libm-2.18-2013.10.so | libm.so.6 |
| librt-2.18-2013.10.so | librt.so.1 |

`vendor/README.md` explains where they live on the device and why a host libc cannot be used.
The build stops with a list of anything missing.

## 2. Build

```sh
python3 build.py            # preflight, build, verify
python3 build.py --check    # preflight only
python3 build.py --clean    # remove build/
```

What happens:

1. **Preflight** — the six vendor files, the ARM cross compiler and `go` (>= 1.21) are checked
   before anything is compiled, so a failure tells you what to install instead of a linker error.
2. **recpump** — `hdpump.c` is cross-compiled for ARMv7 hard-float with `-nostdlib`, its own
   `_start`, 32-bit `time_t`, and the vendor `.so` files passed by path. `tools/arm-relocations.ld`
   keeps the relocation tables in the layout the device's loader requires, and
   `.comment` is stripped afterwards.
3. **hdfr** — the Go daemon is built statically (`CGO_ENABLED=0`) with the version from `VERSION`
   stamped in, and the page assets and boot scripts are copied next to it.
4. **verify** — `tools/verify-arm.py` checks both binaries: ELF32/ARM/EABI5, hard-float ABI, the
   interpreter path, only device libraries in `DT_NEEDED`, relocation-table adjacency, no symbol
   newer than GLIBC_2.18, no `__isoc23_*` or `*_time64`, no debug sections, and every undefined
   symbol exported by the vendor libraries. A binary that would fail on the box fails the build.

Output:

    build/hdfr/hdfrd        static daemon
    build/hdfr/*.html, *.js, *.css, config.json, ca-bundle.pem
    build/hdfr/install.sh, uninstall.sh, nxserver     boot hook scripts
    build/recpump/hdpump    tuner sidecar

### Environment overrides

| Variable | Use |
|---|---|
| `CROSS_COMPILE` | toolchain prefix, default `arm-linux-gnueabihf-` |
| `SYSROOT` | pass `--sysroot` (only needed for an unpacked toolchain) |
| `GO` | path to the `go` command |

## 3. Install on the box

The box is a read-only-rootfs-ish appliance; HDFR installs beside the vendor's own launcher and
removes itself cleanly. Both scripts run **on the device** as root, with the staged files copied to
`/tmp/hdfr-stage`:

```sh
# copy the build output to the device first, e.g.
scp -r build/hdfr/* root@<box>:/tmp/hdfr-stage/

# on the device
sh /tmp/hdfr-stage/install.sh /tmp/hdfr-stage
```

`install.sh` is safe to re-run: it backs up the vendor launcher once, keeps any existing
`config.json`, checks the daemon's own configuration, then writes the boot hook so the daemon starts
on the next boot. `uninstall.sh` puts the vendor launcher back.

The tuner sidecar is not installed by `install.sh` — it is copied to `/root/HDFR/hdpump` and started
by the daemon on the first stream request, so it can be updated on its own:

```sh
scp build/recpump/hdpump root@<box>:/root/HDFR/hdpump
```

Restart the daemon (or the box) after replacing `hdfrd`; the sidecar is replaced by killing the
running one and letting the daemon respawn it on the next play.

See `hdfr/README.md` for the daemon's endpoints, configuration and on-box behaviour, and
`recpump/README.md` for the tuner side.

## 4. Windows (WSL2)

The ARM cross compiler does not exist natively on Windows, so the build runs inside WSL2:

```powershell
wsl --install -d Ubuntu          # once, then reboot
# inside WSL: sudo apt-get install build-essential gcc-arm-linux-gnueabihf golang-go
.\build.ps1                      # same flags: -Check, -Clean, -SkipVerify, -Distro <name>
```

Put the repository on the WSL filesystem (for example `\\wsl$\Ubuntu\home\you\hdfr`) rather than in
`C:\` for reasonable build times.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `missing vendor runtime files in vendor/` | The six device libraries are not in place — see `vendor/README.md`. |
| `undefined reference to _dl_make_stack_executable@GLIBC_PRIVATE` | You are linking against a host libc instead of the vendor one; make sure `vendor/libc.so.6` is the device's. |
| `symbols newer than GLIBC_2.18` | A host header or library leaked into the build. Use the cross toolchain, not the host compiler, and do not add host libraries to the link line. |
| `command not found: arm-linux-gnueabihf-gcc` | Cross toolchain not installed, or use `CROSS_COMPILE` to point at it. |
| `go 1.x is too old` | Install Go 1.21 or newer. |
| Sidecar starts then exits on the box | Check `/root/HDFR/logs/hdpump.log`; the usual cause is a firmware whose ABI differs from the libraries you built against. |
