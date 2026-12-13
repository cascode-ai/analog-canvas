Independent GF180MCU mos reference
.include design.spice
.lib sm141064.spice typical
.temp 27
Vg g 0 1.5 ac 1
Vdn dn 0 1.8
Vdn2 dn2 0 1.8
Vdp dp 0 -1.8
Vdp2 dp2 0 -1.8
Ep p 0 0 g 1
Xn dn g 0 0 nfet_03v3 w=4u l=0.6u nf=2 m=1 par=3 ad=2p as=1p pd=6u ps=5u
Xp dp p 0 0 pfet_03v3 w=4u l=0.6u nf=2 m=1 par=3 ad=2p as=1p pd=6u ps=5u
Xn2 dn2 g 0 0 nfet_03v3 w=4u l=0.6u nf=2 m=2 par=3 ad=2p as=1p pd=6u ps=5u
Xp2 dp2 p 0 0 pfet_03v3 w=4u l=0.6u nf=2 m=2 par=3 ad=2p as=1p pd=6u ps=5u
.control
set numdgt=14
set wr_singlescale
dc vg 1 2.5 0.5
wrdata mos.dc i(vdn) i(vdp) i(vdn2) i(vdp2)
ac lin 1 1 1
wrdata mos.gm -real(i(vdn)) real(i(vdp))
quit
.endc
.end
