GF180 capacitor two-terminal native AC reference
.include 'design.spice'
.lib 'sm141064.spice' @MOSCAP_CORNER@
.lib 'sm141064.spice' @MIMCAP_CORNER@
* The deterministic MIM corner loads cap_mim_new. The legacy density names
* use the same corner parameters and are declared in this separate section.
.lib 'sm141064.spice' cap_mim
.temp @TEMPERATURE@
@BRANCHES@
.control
set noaskquit
set wr_vecnames
set wr_singlescale
set numdgt=16
ac dec 1 @FIRST_HZ@ @LAST_HZ@
wrdata points.txt @VECTORS@
quit
.endc
.end
