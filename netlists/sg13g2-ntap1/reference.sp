* IHP 5e6d592e resistors_mod.lib: ntap1 1 2, R in ohms, w/l in metres.
.subckt taps a b ret
Xdefault a ret ntap1
Xscaled b ret ntap1 r=400 w=2u l=3u m=2
.ends taps
