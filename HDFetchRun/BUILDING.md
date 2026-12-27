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
python3 build.py                    # M616T (default): preflight, build, verify -> build/
python3 build.py --target m605t     # M605T: same -> build/m605t/
python3 build.py --check            # preflight only
python3 build.py --clean            # remove build/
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
| `SYSROOT` | pass `--sysroot` (only needed for an unpacked ARM toolchain); **required** for `--target m605t` (uClibc headers) |
| `M605T_VENDOR` | directory holding the M605T vendor libraries (default `vendor/m605t`) |
| `GO` | path to the `go` command |


### M605T (gen2) target

The M605T uses a different vendor ABI from the M616T, so the same `hdpump.c` compiles with
`-DHDFR_TARGET_M605T` and the daemon compiles with `-tags m605t` (3 tuners, two session slots).
The build output goes to `build/m605t/` so both targets can coexist.

Prerequisites (remove libc6-dev-mipsel-cross, or build with -nostdinc and define explicit -isystem paths. I just uninstall it.):

```sh
sudo apt-get install build-essential curl bzip2 gcc-mipsel-linux-gnu binutils-mipsel-linux-gnu linux-libc-dev-mipsel-cross linux-source
sudo apt-get remove libc6-dev-mipsel-cross
export KHDR=/usr/mipsel-linux-gnu/include
```

Six runtime files from a working M605T go in `vendor/m605t/` (see `vendor/README.md`):
`libc.so.0 libpthread.so.0 libdl.so.0 libm.so.0 librt.so.0 ld-uClibc.so.0`.

The C compiler also needs the box's uClibc 0.9.32 headers (the device image has no headers).
Generate a sysroot once from a uClibc 0.9.32 source tree and the MIPS kernel headers, for example:

```sh
# in $HOME directory, download uClibc v0.9.32 and configure it
mkdir -p ~/toolchains/mips-sysroot && cd ~/toolchains/mips-sysroot
cd ~/toolchains/mips-sysroot
curl -fLO https://www.uclibc.org/downloads/uClibc-0.9.32.tar.bz2
tar xjf uClibc-0.9.32.tar.bz2 --strip-components=1
```

Set little-endian and some other stuff

```sh
make ARCH=mips defconfig
sed -i \
  -e 's/^CONFIG_MIPS_ISA_1=y/# CONFIG_MIPS_ISA_1 is not set/' \
  -e 's/^# CONFIG_MIPS_ISA_MIPS32 is not set/CONFIG_MIPS_ISA_MIPS32=y/' \
  -e 's/^ARCH_WANTS_BIG_ENDIAN=y/# ARCH_WANTS_BIG_ENDIAN is not set/' \
  -e 's/^# ARCH_WANTS_LITTLE_ENDIAN is not set/ARCH_WANTS_LITTLE_ENDIAN=y/' \
  -e "s|^KERNEL_HEADERS=.*|KERNEL_HEADERS=\"$KHDR\"|" \
  -e 's/^# UCLIBC_HAS_THREADS_NATIVE is not set/UCLIBC_HAS_THREADS_NATIVE=y/' \
  -e 's/^# UCLIBC_SUSV3_LEGACY is not set/UCLIBC_SUSV3_LEGACY=y/' \
  -e 's|^CROSS_COMPILER_PREFIX=.*|CROSS_COMPILER_PREFIX="mipsel-linux-gnu-"|' \
  .config

yes '' | make ARCH=mips oldconfig
```

And then.. (KHDR probably in /usr/mipsel-linux-gnu/include - should be set above already):

```sh
make ARCH=mips headers
make -C extra/scripts unifdef
SYSROOT=$HOME/toolchains/mips-sysroot
mkdir -p "$SYSROOT/usr/include"
sh extra/scripts/install_headers.sh include "$SYSROOT/usr/include" .
cp -a $KHDR/{asm,asm-generic,linux} "$SYSROOT/usr/include/"
```

Then, change to HDFetchRun directory and build:

```sh
SYSROOT=$HOME/toolchains/mips-sysroot python3 build.py --target m605t
python3 tools/make_bundle.py  --target m605t
```

The MIPS build links with the vendor uClibc, hard-float double-precision ABI (`-mfp32` on this
toolchain), SysV hash tables, and `/lib/ld-uClibc.so.0`; `tools/verify-mips.py` checks the
interpreter, NEEDED libraries, FP ABI and exported symbols the same way `verify-arm.py` does for
the M616T.

On the M605T the daemon is compiled with `-tags m605t` (tuners: 2 session slots, signal sweep on
module 3) and starts `hdpump` directly rather than through `/lib/ld-linux-armhf.so.3`. The gen2
rootfs is a ramfs, so only `/root` persists; the staged boot files are therefore `boot.html` and
`boot.sh` rather than the gen3 `nxserver` wrapper:

* `install.sh` copies HDFR into `/root/HDFR`, backs up `/root/yx_config_user.ini` and runs
  `hdfrd -configure`, which points `homepage_url` at `file:///root/HDFR/boot.html`.
* `boot.html` loads in the vendor browser on every boot, starts `boot.sh` through the takin bridge,
  then redirects to the HTTP UI (`http://127.0.0.1:8080/ui/`).
* `boot.sh` applies the boot-count breaker, starts `hdfrd -serve` detached and leaves the stock
  homepage in place if anything is missing or crashes.
* Nothing under `/usr` is modified; `/home/hybroad` is on the ramfs and resets every boot.
* `uninstall.sh` restores `homepage_url` and removes `/root/HDFR`.

Because the gen2 image has no writable resident rootfs outside `/root`, the gen3 local.rc
partition-format hardening has no direct gen2 equivalent; the vendor `local.rc` resets on every
boot.

## 3. Install on the box

`tools/hdfrctl.py` does the whole round trip over the box's telnet shell (port 2323, unauthenticated,
root): it stages the build in `/tmp/hdfr-stage`, verifies every file by md5, then runs the staged
`install.sh` or `uninstall.sh`.

```sh
python3 tools/hdfrctl.py                       # menu against 10.1.1.126:2323
python3 tools/hdfrctl.py --host 10.1.1.94      # another box
python3 tools/hdfrctl.py --action stage        # scripted
python3 tools/hdfrctl.py --action install --start --yes
python3 tools/hdfrctl.py --action uninstall --yes
python3 tools/hdfrctl.py --action status
python3 tools/hdfrctl.py --target m605t --host 192.168.50.2   # gen2 box, payload from build/m605t/
```

`tools/make_bundle.py` takes the same `--target m605t`; M605T bundles are written to
`dist/hdfr-bundle-m605t-<VERSION>.tar.gz` and carry `boot.html`/`boot.sh` instead of
`nxserver`. The manifest records the target, and `hdfrd` refuses a bundle tagged for the other
generation (older untagged bundles are still accepted on the M616T only).

The menu reports whether HDFR is installed on the box, what the local build is, and whether the
staged copy still matches it. **Install refuses a stage that does not match `build/`**, and
**uninstall refuses if the vendor launcher backup is missing**. Files travel either way the box can
take them: an HTTP server here that the box pulls from (default when reachable), or the payload
pushed through the shell as base64 (works from WSL2, whose own address the LAN cannot reach).

`install.sh` is safe to re-run: it backs up the vendor launcher once, keeps any existing
`config.json`, checks the daemon's own configuration, then writes the boot hook so the daemon starts
on the next boot. `uninstall.sh` puts the vendor launcher back. Both are staged with the build and
run on the device; nothing is installed from the host directly.

The tuner sidecar travels with the payload: `build.py` writes `build/recpump/hdpump`, the staging
step copies it into `/tmp/hdfr-stage/hdpump`, and `install.sh` installs it as `/root/HDFR/hdpump`
(or keeps an existing one if the stage has none). The daemon starts it on the first stream request,
so it can be replaced by killing the running sidecar.

If you have no telnet shell on the box, the manual path still works: copy `build/hdfr/*` and
`build/recpump/hdpump` into `/tmp/hdfr-stage` by some other means, then run
`sh /tmp/hdfr-stage/install.sh /tmp/hdfr-stage` as root on the device.

See `hdfr/README.md` for the daemon's endpoints, configuration and on-box behaviour, and
`recpump/README.md` for the tuner side.

## 4. Windows (WSL2)

The ARM cross compiler does not exist natively on Windows, so the build runs inside WSL2:

```powershell
wsl --install -d Ubuntu          # once, then reboot
# inside WSL: sudo apt-get install build-essential gcc-arm-linux-gnueabihf golang-go
.\build.ps1                      # same flags: -Check, -Clean, -SkipVerify, -Distro <name>
.\hdfrctl.ps1                    # stage / install / uninstall, same menu
.\hdfrctl.ps1 -Action stage      # or scripted: -TargetHost, -TargetPort, -Start, -Yes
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
