/* Keep the dynamic relocation tables adjacent for the stock glibc loader.
 *
 * The device's ld-linux (glibc 2.18) treats DT_REL..DT_RELSZ as one block and
 * expects it to end exactly where DT_JMPREL begins. A modern binutils moves
 * copy relocations (which you get as soon as a program touches libc data such
 * as stdout) into their own .rel.bss, which lands outside that block and makes
 * the loader fail at start-up. Folding every .rel.* input into .rel.dyn, ahead
 * of .rel.plt, restores the layout the loader expects.
 */
SECTIONS
{
  .rel.dyn :
  {
    *(.rel.init)
    *(.rel.text .rel.text.*)
    *(.rel.rodata .rel.rodata.*)
    *(.rel.data.rel.ro .rel.data.rel.ro.*)
    *(.rel.data .rel.data.*)
    *(.rel.tdata .rel.tdata.*)
    *(.rel.tbss .rel.tbss.*)
    *(.rel.got)
    *(.rel.bss .rel.bss.*)
    *(.rel.dyn)
  }
  .rel.plt :
  {
    *(.rel.plt)
  }
}
INSERT AFTER .dynstr;
