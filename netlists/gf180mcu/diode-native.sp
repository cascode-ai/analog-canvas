Independent GF180MCU level-3 junction reference, one native master per deck
.include design.spice
.lib sm141064.spice @CORNER@
.temp 27
.options gmin=1e-16 abstol=1e-15
Vdrive bias 0 dc -1 ac 1
Vbase bias a 0
Varea bias b 0
Vedge bias c 0
Vcopies bias d 0
Vzero bias e 0
Vomit bias f 0
Vdimensions bias g 0
Vdimcopies bias h 0
Dbase a 0 @MASTER@ area=4e-12 pj=8e-6 m=1
Darea b 0 @MASTER@ area=9e-12 pj=8e-6 m=1
Dedge c 0 @MASTER@ area=4e-12 pj=12e-6 m=1
Dcopies d 0 @MASTER@ area=4e-12 pj=8e-6 m=3
Dzero e 0 @MASTER@ area=4e-12 pj=0
Domit f 0 @MASTER@ area=4e-12
Ddimensions g 0 @MASTER@ w=2e-6 l=2e-6
Ddimcopies h 0 @MASTER@ w=3e-6 l=4e-6 m=2
.control
set numdgt=17
set wr_singlescale
dc Vdrive -1 0.8 0.1
wrdata diode.dc i(Vbase) i(Varea) i(Vedge) i(Vcopies) i(Vzero) i(Vomit) i(Vdimensions) i(Vdimcopies)
alter Vdrive -1
ac lin 1 1meg 1meg
wrdata diode.reverse i(Vbase) i(Varea) i(Vedge) i(Vcopies) i(Vzero) i(Vomit) i(Vdimensions) i(Vdimcopies)
alter Vdrive 0.4
ac lin 1 1meg 1meg
wrdata diode.forward i(Vbase) i(Varea) i(Vedge) i(Vcopies) i(Vzero) i(Vomit) i(Vdimensions) i(Vdimcopies)
quit
.endc
.end
