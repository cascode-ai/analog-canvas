* Native omitted and scaled pairs
.subckt bipolar c1 b1 c2 b2 c3 b3 c4 b4 c5 b5 c6 b6 c7 b7 c8 b8 ret sub0 sub1
XQ1 c1 b1 ret sub0 npn13G2
XQ2 c2 b2 ret sub1 npn13G2 le=900n we=70n Nx=2
XQ3 c3 b3 ret sub0 npn13G2l
XQ4 c4 b4 ret sub1 npn13G2l le=1u we=70n Nx=3
XQ5 c5 b5 ret sub0 npn13G2v
XQ6 c6 b6 ret sub1 npn13G2v le=4u we=120n Nx=2
XQ7 c7 b7 ret pnpMPA
XQ8 c8 b8 ret pnpMPA a=1.4p p=5.4u m=2
.ends bipolar
