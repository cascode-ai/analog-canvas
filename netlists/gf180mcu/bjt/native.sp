GF180MCU fixed-emitter bipolar native reference
.include design.spice
.lib sm141064.spice @CORNER@
.temp 27
Vbias drive 0 0.65 ac @BASE_AC@

* Each two-copy measurement uses two independent native X calls in parallel.
* Collector and base currents into the device are -i(Vc) and -i(Eb).
* Substrate drive alternates 1 and 0.5 V across geometries to expose miswiring.

* npn_00p54x02p00
Vc1a c1a 0 1.2
Eb1a b1a 0 drive 0 1
Vs1a s1a 0 0 ac @SUB_AC_1@
Xq1a c1a b1a 0 s1a npn_00p54x02p00
Vc1b c1b 0 1.2
Eb1b b1b 0 drive 0 1
Vs1b s1b 0 0 ac @SUB_AC_1@
Xq1b1 c1b b1b 0 s1b npn_00p54x02p00 par=2 dtemp=0
Xq1b2 c1b b1b 0 s1b npn_00p54x02p00 par=2 dtemp=0

* npn_00p54x04p00
Vc2a c2a 0 1.2
Eb2a b2a 0 drive 0 1
Vs2a s2a 0 0 ac @SUB_AC_0.5@
Xq2a c2a b2a 0 s2a npn_00p54x04p00
Vc2b c2b 0 1.2
Eb2b b2b 0 drive 0 1
Vs2b s2b 0 0 ac @SUB_AC_0.5@
Xq2b1 c2b b2b 0 s2b npn_00p54x04p00 par=2 dtemp=0
Xq2b2 c2b b2b 0 s2b npn_00p54x04p00 par=2 dtemp=0

* npn_00p54x08p00
Vc3a c3a 0 1.2
Eb3a b3a 0 drive 0 1
Vs3a s3a 0 0 ac @SUB_AC_1@
Xq3a c3a b3a 0 s3a npn_00p54x08p00
Vc3b c3b 0 1.2
Eb3b b3b 0 drive 0 1
Vs3b s3b 0 0 ac @SUB_AC_1@
Xq3b1 c3b b3b 0 s3b npn_00p54x08p00 par=2 dtemp=0
Xq3b2 c3b b3b 0 s3b npn_00p54x08p00 par=2 dtemp=0

* npn_00p54x16p00
Vc4a c4a 0 1.2
Eb4a b4a 0 drive 0 1
Vs4a s4a 0 0 ac @SUB_AC_0.5@
Xq4a c4a b4a 0 s4a npn_00p54x16p00
Vc4b c4b 0 1.2
Eb4b b4b 0 drive 0 1
Vs4b s4b 0 0 ac @SUB_AC_0.5@
Xq4b1 c4b b4b 0 s4b npn_00p54x16p00 par=2 dtemp=0
Xq4b2 c4b b4b 0 s4b npn_00p54x16p00 par=2 dtemp=0

* npn_05p00x05p00
Vc5a c5a 0 1.2
Eb5a b5a 0 drive 0 1
Vs5a s5a 0 0 ac @SUB_AC_1@
Xq5a c5a b5a 0 s5a npn_05p00x05p00
Vc5b c5b 0 1.2
Eb5b b5b 0 drive 0 1
Vs5b s5b 0 0 ac @SUB_AC_1@
Xq5b1 c5b b5b 0 s5b npn_05p00x05p00 par=2 dtemp=0
Xq5b2 c5b b5b 0 s5b npn_05p00x05p00 par=2 dtemp=0

* npn_10p00x10p00
Vc6a c6a 0 1.2
Eb6a b6a 0 drive 0 1
Vs6a s6a 0 0 ac @SUB_AC_0.5@
Xq6a c6a b6a 0 s6a npn_10p00x10p00
Vc6b c6b 0 1.2
Eb6b b6b 0 drive 0 1
Vs6b s6b 0 0 ac @SUB_AC_0.5@
Xq6b1 c6b b6b 0 s6b npn_10p00x10p00 par=2 dtemp=0
Xq6b2 c6b b6b 0 s6b npn_10p00x10p00 par=2 dtemp=0

* pnp_05p00x00p42
Vc7a c7a 0 -1.2
Eb7a b7a 0 drive 0 -1
Xq7a c7a b7a 0 pnp_05p00x00p42
Vc7b c7b 0 -1.2
Eb7b b7b 0 drive 0 -1
Xq7b1 c7b b7b 0 pnp_05p00x00p42 par=2 dtemp=0
Xq7b2 c7b b7b 0 pnp_05p00x00p42 par=2 dtemp=0

* pnp_10p00x00p42
Vc8a c8a 0 -1.2
Eb8a b8a 0 drive 0 -1
Xq8a c8a b8a 0 pnp_10p00x00p42
Vc8b c8b 0 -1.2
Eb8b b8b 0 drive 0 -1
Xq8b1 c8b b8b 0 pnp_10p00x00p42 par=2 dtemp=0
Xq8b2 c8b b8b 0 pnp_10p00x00p42 par=2 dtemp=0

* pnp_05p00x05p00
Vc9a c9a 0 -1.2
Eb9a b9a 0 drive 0 -1
Xq9a c9a b9a 0 pnp_05p00x05p00
Vc9b c9b 0 -1.2
Eb9b b9b 0 drive 0 -1
Xq9b1 c9b b9b 0 pnp_05p00x05p00 par=2 dtemp=0
Xq9b2 c9b b9b 0 pnp_05p00x05p00 par=2 dtemp=0

* pnp_10p00x10p00
Vc10a c10a 0 -1.2
Eb10a b10a 0 drive 0 -1
Xq10a c10a b10a 0 pnp_10p00x10p00
Vc10b c10b 0 -1.2
Eb10b b10b 0 drive 0 -1
Xq10b1 c10b b10b 0 pnp_10p00x10p00 par=2 dtemp=0
Xq10b2 c10b b10b 0 pnp_10p00x10p00 par=2 dtemp=0

.control
set numdgt=16
set wr_singlescale
@ANALYSES@
quit
.endc
.end
