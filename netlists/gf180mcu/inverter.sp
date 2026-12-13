Independent GF180MCU inverter reference
.include design.spice
.lib sm141064.spice typical
.lib sm141064.spice res_typical
.temp 27
Vg g 0 0
Vdd vdd 0 3.3
X1 out g 0 0 nfet_03v3 w=4u l=0.6u
X2 out g vdd vdd pfet_03v3 w=8u l=0.6u
X3 out 0 0 ppolyf_u_1k r_length=50u r_width=2u
.control
set numdgt=14
set wr_singlescale
dc vg 0 3.3 0.3
wrdata inverter.dc v(out)
quit
.endc
.end
