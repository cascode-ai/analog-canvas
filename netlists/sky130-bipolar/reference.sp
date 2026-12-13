* Native omitted and scaled pairs
.subckt bipolar c1 b1 c2 b2 c3 b3 c4 b4 c5 b5 c6 b6 ret sub0 sub1
XQ1 c1 b1 ret sub0 sky130_fd_pr__npn_05v5_W1p00L1p00
XQ2 c2 b2 ret sub1 sky130_fd_pr__npn_05v5_W1p00L1p00 m=2
XQ3 c3 b3 ret sky130_fd_pr__pnp_05v5_W0p68L0p68
XQ4 c4 b4 ret sky130_fd_pr__pnp_05v5_W0p68L0p68 m=2
XQ5 c5 b5 ret sky130_fd_pr__pnp_05v5_W3p40L3p40
XQ6 c6 b6 ret sky130_fd_pr__pnp_05v5_W3p40L3p40 m=2
.ends bipolar
