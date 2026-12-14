GF180 five-family reference, independent of Canvas
.include design.spice
.lib sm141064.spice typical
.lib smbb000149.spice typical
.lib sm141064.spice res_typical
.lib sm141064.spice moscap_typical
.lib sm141064.spice mimcap_typical
.lib sm141064.spice cap_mim
.lib sm141064.spice bjt_typical
.lib sm141064.spice diode_typical
.temp 27
Vdd vdd 0 3.3
Vg g 0 1.05 ac 1
Vb b 0 0.64
Xf vdd load efuse pblow=0
Xr load out 0 ppolyf_u_1k r_length=10u r_width=2u
Xn out g 0 0 nfet_03v3 w=4u l=0.6u
Xq out b 0 0 npn_05p00x05p00
D1 0 out diode_nd2ps_03v3 area=4p pj=8u
Xc out 0 cap_mim_1f0ff c_length=20u c_width=20u
Xm out 0 cap_nmos_03v3 c_length=5u c_width=5u
.control
set numdgt=14
set wr_singlescale
op
wrdata mixed3006.op v(out) i(vdd) i(vb)
ac dec 1 1meg 100meg
wrdata mixed3006.ac v(out)
quit
.endc
.end
