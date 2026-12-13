Independent GF180MCU poly reference
.include design.spice
.lib sm141064.spice res_typical
.temp 27
Va a 0 1 ac 1
Vb b 0 1 ac 1
Vs1 sub1 0 0
Vs2 sub2 0 0
Xr1 a 0 sub1 ppolyf_u_1k r_length=10u r_width=2u
Xr2 b 0 sub2 ppolyf_u_1k r_length=18u r_width=3u
.control
set numdgt=14
set wr_singlescale
op
wrdata poly.op i(va) i(vb)
ac lin 1 1meg 1meg
wrdata poly.ac i(vs1) i(vs2)
quit
.endc
.end
