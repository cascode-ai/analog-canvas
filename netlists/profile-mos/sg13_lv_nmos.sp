* Native sg13_lv_nmos
.subckt probe base one pair wide edge zero area series g s b
Xbase base g s b sg13_lv_nmos w=2u l=500n ng=2
Xone one g s b sg13_lv_nmos w=2u l=500n ng=1
Xpair pair g s b sg13_lv_nmos w=2u l=500n ng=2 m=2
Xwide wide g s b sg13_lv_nmos w=4u l=500n ng=2
Xedge edge g s b sg13_lv_nmos w=150n l=130n
Xzero zero g s b sg13_lv_nmos w=2u l=500n ng=2 ad=0 as=0 pd=0 ps=0
Xarea area g s b sg13_lv_nmos w=2u l=500n ng=2 ad=2p as=1p pd=6u ps=4u
Xseries series g s b sg13_lv_nmos w=2u l=500n ng=2 ad=2p as=0 pd=6u ps=4u
.ends probe
