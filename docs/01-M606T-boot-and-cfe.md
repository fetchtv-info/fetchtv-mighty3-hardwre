# 01 — Boot chain and the CFE bootloader

Everything here was recovered from a retail **Fetch TV Mighty** gen2 (Hybroad
**M605T**, BCM7231) flash dump and running system. Claims are labelled:

| Label | Meaning |
|---|---|
| **verified** | Observed in the flash dump or on the device, output captured |
| **reported** | Printed by the loader / present in the loader image, not independently exercised |
| **untested** | Present, but not exercised |

## 1.1 Serial console

The BCM7231 exposes three 16550-compatible UARTs, all visible in the kernel log
(**verified**):

```
serial8250.0: ttyS0 at MMIO 0x10406900 (irq = 65) is a 16550A
serial8250.0: ttyS1 at MMIO 0x10406940 (irq = 66) is a 16550A
serial8250.0: ttyS2 at MMIO 0x10406980 (irq = 67) is a 16550A
console [ttyS0] enabled, bootconsole disabled
```

- The console UART is **uart0** / `ttyS0` at `0x10406900`.
- The kernel command line does not carry `console=`; the console is enabled by
  the kernel configuration, and CFE's own image contains `uart0`, `16550 DUART`
  and `BOOT_CONSOLE` strings.
- The physical debug header pinout and console line settings on this board have
  **not yet been confirmed** (**untested**). Use a 3.3 V USB-to-TTL adapter and
  connect GND plus the crossed data pair only; do not connect an RS232-level
  adapter.

## 1.2 Boot chain

`Boot ROM` → `CFE v3.9.689` → Linux kernel from `flash0.kernelN`.

- CFE reports its board name as **M605T**, stored in the CFE environment as
  `CFEVERSION=3.9.689` and `BOARDNAME=M605T` (**verified** in NVRAM).
- CFE is a flat **MIPS32 little-endian** image linked at `0x80000000`. The reset
  vectors at `0x80000000` branch into the loader (`b 0x80000cc8`, `b 0x80000fcc`);
  the image occupies the start of the 1536 KiB `cfe` NAND partition, with erased
  `0xff` space after the code/data.
- Banner format string in the image (**reported**):

```
%s CFE v%d.%d.%d, CFE core v%d.%d, Endian Mode: %s
```

  with build date `Tue Aug 7 16:09:22 CST 2012` and `Copyright (C) Beijing Yuxing
  Software Co., Ltd.`

- CFE selects the kernel partition from the `KERNEL` environment variable and
  starts a compressed image with the `boot -z -elf` command. The boot-argument
  template embedded in CFE is (**reported**):

```
boot -z -elf flash0.kernel%d: 'ro kernel=flash0.kernel%d runlevel=%d eth-mac-addr=0x%x,0x%x,0x%x,0x%x,0x%x,0x%x bmem=128M@64M bmem=%dM@512M %s'
```

The resulting kernel command line seen on the running box is (**verified**; MAC
replaced with a placeholder):

```
ro kernel=flash0.kernel1 runlevel=1 eth-mac-addr=0x2,0x1a,0x2b,0x3c,0x4d,0x5e bmem=128M@64M bmem=256M@512M mtdparts=brcmnand.0:1536K(cfe),384K(nvram),384K(nvram_bak),1408K(config0),1408K(config1),1024K(reserve),1024K(kreserv),54272K(kernel0),54272K(kernel1),146432K(roothome)
```

Kernel-side boot messages confirming CFE hand-off (**verified**):

```
Fetching vars from bootloader... found 4 vars.
Using 1024 MB + 0 MB RAM (from CFE)
```

- Both kernel partitions begin with a signed-container header whose marker bytes
  match the `<mark]` string present in CFE. CFE includes the `scbt_verify.c`
  image-verification code and the strings `get signinfo ok`, `Verify Ok.`,
  `RSA verify successful!` and `Entry address is 0x%p`.

## 1.3 Flash layout

The NAND is 256 MiB (`brcmnand.0`), with ten MTD partitions defined in the
`mtdparts` command-line argument (**verified**):

| MTD | Name | Offset | Size | Contents |
|---|---|---|---|---|
| 0 | `cfe` | `0x00000000` | 1536 KiB | CFE v3.9.689 bootloader |
| 1 | `nvram` | `0x00180000` | 384 KiB | CFE environment (primary) |
| 2 | `nvram_bak` | `0x001e0000` | 384 KiB | CFE environment (backup) |
| 3 | `config0` | `0x00240000` | 1408 KiB | Board identity + splash logo |
| 4 | `config1` | `0x003a0000` | 1408 KiB | Board identity + splash logo (twin copy) |
| 5 | `reserve` | `0x00500000` | 1024 KiB | Reserved |
| 6 | `kreserv` | `0x00600000` | 1024 KiB | Reserved |
| 7 | `kernel0` | `0x00700000` | 54272 KiB | Linux kernel image (signed container) |
| 8 | `kernel1` | `0x03c00000` | 54272 KiB | Linux kernel image (signed container) |
| 9 | `roothome` | `0x07100000` | 146432 KiB | UBI root filesystem (`UBI#` header at offset 0) |

## 1.4 NVRAM environment

- `nvram` and `nvram_bak` each carry a binary header followed by NUL-separated
  `NAME=VALUE` strings. CFE checks a checksum on load; its image contains
  `Checksum error(%0x, %0x), bad/old nvram` and `No checksum found!` messages.
- Environment present in the dump (**verified**):

```
CFEVERSION=3.9.689
BOARDNAME=M605T
BOOTOK=6
RUNLEVEL=1
KERNEL0VERSION=3.7.9363
KERNEL1VERSION=3.7.9363
KERNEL=1
BAKKERNEL=0
BOOTTIME=0
```

- Other environment keys and defaults referenced by the CFE image (**reported**):
  `BOOT_CONSOLE`, `PROMPT`, `CMD_ECHO`, `ETH0_SPEED`, `ETH0_MDIO_MODE`,
  `ETH0_PHYADDR`, `ETH0_HWADDR`, `ETH_OFF`, `ETH_DBG`, `BOOTMAC`, `SERVERIP`,
  `AUTOIP`, `BOOT_SERVER`, `BOOT_FILE`, `BOOT_SCRIPT`, `BOOT_OPTIONS`,
  `BOOT_DEVICE`, `BOOT_FLAGS`, `NET_DEVICE`, `NET_IPADDR`, `NET_NETMASK`,
  `NET_GATEWAY`, `NET_NAMESERVER`, `NET_DOMAIN`, `USBMODE`, `SPLASH_TIME`,
  `TV_SYSTEM`, `CFE_MEMORYSIZE`.

`setenv` / `unsetenv` manage these at the prompt; `-p` stores a variable
permanently in NVRAM.

## 1.5 Boot behaviour and interrupt keys

During autoboot CFE prints `Starting ......`. The image contains the following
messages (**reported**; interaction on hardware is **untested**):

| Key | Message / effect |
|---|---|
| `Ctrl-C` | Cancels automatic startup; prints the banner line `Automatic startup canceled via Ctrl-C` |
| `Ctrl-U` | `USB set to manual mode via Ctrl-U` (`USBMODE`) |
| `Ctrl-S` | `Splash screen disabled via Ctrl-S` |
| `Ctrl-E` | `Ethernet disabled via Ctrl-E` (`ETH_OFF`) |

The interactive prompt is `CFE> ` and the image also carries a `PROMPT` variable
and `CMD_ECHO` support.

CFE also contains a network auto-configuration path: strings `server ip = [%s]`,
`fmt_autonet = [%s]`, `fmt_netcfg = [%s]`, `BOOTMAC`, `AUTOIP`, `SERVERIP`, and

```
load -addr=0x%x -max=%d %s:%s.cfg
```

plus `No config file for %s found` indicate it can request a per-device `.cfg`
file over TFTP and apply network/boot settings from it (**reported**, not
exercised).

## 1.6 The CFE command surface

The loader image carries the following built-in command text (**reported**):

| Command | What it does (per its help text) |
|---|---|
| `help` | List commands; `help <cmd>` prints usage |
| `printenv` / `setenv` / `unsetenv` | Show, set and clear environment variables (`setenv [-ro] [-p] var value`) |
| `show devices` / `show memory` / `show heap` / `show osd` | Device list, physical memory map, CFE heap statistics, OSD display |
| `waitusb` | Wait for a USB device to be recognised (`-t=timeout`, `-d=device`) |
| `ifconfig` | Configure an Ethernet interface (`-addr=`, `-mask=`, `-gw=`, `-dns=`, `-domain=`, `-speed=`, `-loopback=`, `-hwaddr=`, `-auto`, `-off`) |
| `ping` | ICMP echo test (`ping [-t] [-x] [-f] remote-host`) |
| `boot` | Load and execute a program (`-elf`, `-srec`, `-raw`, `-z`, `-loader=`, `-tftp`, `-fatfs`, `-addr=`, `-max=`) |
| `load` | Load an executable/data file into memory without executing it |
| `save` | Save a memory region to a remote file via TFTP (`save host:file addr len`) |
| `go` | Start a program previously loaded with `load` |
| `batch` | Load and execute a batch file from a device |
| `d` / `u` / `e` | Dump, disassemble, or edit memory (`-b/-h/-w/-q`, `-p`, `-v`) |
| `f` / `t` | Fill or test memory (`f [-b|-h|-w|-q] addr len pattern`, `t [-b|-h|-w] [-lt|-eq|-gt] addr pattern`) |
| `setrunlevel` | Set the `RUNLEVEL` environment variable |
| `setmemsize` | Set OS memory size in MB |
| `setbootmac` | Set the `BOOTMAC` environment variable (12 hexadecimal digits) |
| `flash` | Update a flash device from a file or another device (`-addr=`, `-size=`, `-offset=`, `-noerase`, `-forceerase`, `-blockerase`, `-noheader`, `-revend`, `-forcewrite`) |
| `reboot` | Reboot the system |

Device names visible to CFE include `flash0`, `flash0.cfe`, `flash0.nvram`,
`flash0.nvrambak`, `flash0.config0`, `flash0.config1`, `flash0.kernel0`,
`flash0.kernel1` and `flash0.roothome` (**reported** from image strings).

## 1.7 Image formats and flash header checks

- `flash` validates a CFE flash image header before writing: strings include
  `Invalid header seal. This is not a CFE flash image.`,
  `Flash image contains CFE version %d.%d.%d for board '%s'`,
  `This flash image is not appropriate for board type '%s'` (expects `M605T`),
  `Flash image size is bogus!` and `CRC is incorrect. Calculated CRC is %08X`.
- A successful write to the boot flash device restarts the firmware; CFE prints
  `**DO NOT TURN OFF YOUR MACHINE UNTIL IT REBOOTS!**`.
- `load`/`boot` support ELF, S-record, raw and compressed (`-z`) images, from
  flash, FAT, raw filesystem or TFTP sources, with `-addr` and `-max` limits.

## 1.8 Config partitions

`config0` and `config1` are identical twin 1408 KiB images (**verified** in the
dump). Header fields observed at the start of the partition:

| Offset | Field | Notes |
|---|---|---|
| `0x00` | Magic `0x4056` | little-endian `56 40 00 00` |
| `0x04` | Board name | `M605T`, NUL-padded |
| `0x18` | Serial code | ASCII string (device-specific; redacted in examples) |
| `0x2c` | MAC address | 6 bytes (device-specific; redacted in examples) |
| `0x1000` | Splash logo | JPEG (`JFIF`), followed by other board/settings data |

CFE image strings show it reading these partitions and printing `Serial code:
%s`, `Board name: %s`, `MAC address: %02x:%02x:%02x:%02x:%02x:%02x`; it validates
the logo (`This logo is not Correct Jpeg data!`, `Jpeg info: width=%d height=%d`)
and reports `get config checksum error!` on a bad checksum.

## 1.9 What persists, and cautions

- Variables written with `setenv -p` are stored in `nvram` (and checked by
  checksum on the next boot); `unsetenv` removes them.
- Flash writes via `flash` are restricted to a matching board name, valid header
  and correct CRC; do not remove power while the loader reports it is rewriting
  the boot flash device.
- `nvram` and `nvram_bak`, and `config0` and `config1`, are dual copies — keep
  both consistent when modifying either.
- The UART is 3.3 V TTL. Never connect a ±12 V RS232 port.
