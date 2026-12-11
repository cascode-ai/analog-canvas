* SKY130 continuous models_fet.spice, native X-call units: um and um^2.
.subckt junctions domit dzero darea g s b
Xomit domit g s b sky130_fd_pr__nfet_01v8 w=1 l=0.15 nf=1 m=1
Xzero dzero g s b sky130_fd_pr__nfet_01v8 w=1 l=0.15 nf=1 m=1 ad=0 as=0 pd=0 ps=0
Xarea darea g s b sky130_fd_pr__nfet_01v8 w=1 l=0.15 nf=1 m=1 ad=0.29 as=0.29 pd=2.58 ps=2.58
.ends junctions
