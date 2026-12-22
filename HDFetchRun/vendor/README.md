# Vendor runtime files

`build.py` will not build without six libraries copied from a **target device**. They are
proprietary and device-specific, so they are not in this repository and must never be committed.

Copy these six files out of a working STB into this directory, keeping their names:

    libc.so.6
    libpthread.so.0
    libdl.so.2
    libm.so.6
    librt.so.1
    ld-linux-armhf.so.3

## Where they come from

On the FetchTV M616T they live in `/lib` (this is a glibc 2.18, 2013-vintage, 32-bit-time
userspace on ARMv7 hard-float). Any read-only copy is fine — the console, SCP, a
firmware image extract; nothing needs to be installed on the device.

    # on the device, if you have a shell: stage a copy somewhere you can fetch from
    mkdir -p /tmp/vendor
    cp /lib/libc.so.6 /lib/libpthread.so.0 /lib/libdl.so.2 /lib/libm.so.6 \
       /lib/librt.so.1 /lib/ld-linux-armhf.so.3 /tmp/vendor/

Some firmware names them with version suffixes (for example
`libc-2.18-2013.10.so`). If that is what you have, rename or symlink them to the six names above.

## Why the build needs a device

The build links against the *target's* libc, not the host's. A Debian/Ubuntu
`arm-linux-gnueabihf-gcc` ships glibc 2.30+ with 64-bit `time_t`; linking against it produces a
binary whose symbols this device cannot resolve. That is why the compile line is `-nostdlib` with
the vendor `libc.so.6` passed by path, and why `tools/verify-arm.py` fails the build if any
symbol newer than GLIBC_2.18, any `__isoc23_*`, or any `*_time64` sneaks in.

The device's own loader (`ld-linux-armhf.so.3`) is used at runtime, so the binary is portable
across boxes of the same firmware generation but not across glibc generations. If you build for a
different firmware, pull a fresh set from *that* box and rebuild.

## Not needed here

The tuner and player libraries (`libnexus.so`, `libnxclient.so`, `libzebra.so`) are **not** build
inputs for the tuner sidecar: it loads them from the device at runtime by absolute path. They are
only needed at link time if you also build components that link them directly.


## M605T (gen2)

The gen2 sidecar uses the box's uClibc 0.9.32 runtime instead of glibc. Put its files in
`vendor/m605t/` (also excluded from Git by `vendor/*`):

    libc.so.0
    libpthread.so.0
    libdl.so.0
    libm.so.0
    librt.so.0
    ld-uClibc.so.0

They live in `/lib` on the M605T and are symlinks to `libuClibc-0.9.32.so` / `libpthread-0.9.32.so`
/ `ld-uClibc-0.9.32.so`. Copy the targets (not the symlink files) so the host directory contents are
real ELF files:

    cp -L /lib/libc.so.0 /lib/libpthread.so.0 /lib/libdl.so.0 /lib/libm.so.0 \
          /lib/librt.so.0 /lib/ld-uClibc.so.0 /tmp/vendor-m605t/

The tuner/platform libraries (`libnexus.so`, `libnxclient.so`, `libzebra.so`) again stay on the
device and are loaded by absolute path at runtime.
