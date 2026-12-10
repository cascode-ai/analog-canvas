* IHP 5e6d592e resistors_mod.lib: ptap1 1 2, R in ohms, w/l in metres.
.subckt taps a b ret
Xdefault a ret ptap1
Xscaled b ret ptap1 r=400 w=2u l=3u m=2
.ends taps
