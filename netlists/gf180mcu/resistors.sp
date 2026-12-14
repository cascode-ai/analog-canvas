Independent native GF180MCU resistor witnesses
.include design.spice
.lib sm141064.spice res_typical
.temp 27
.param vdrive=0.1
* Native calls written in formal order. Both end and body sources are measured.
* nplus_u
Vp01a drive01a 0 {vdrive} ac 1
Vs01a bulk01a 0 0
Xr01a drive01a 0 bulk01a nplus_u r_length=10u r_width=2u
Vp01b drive01b 0 {vdrive} ac 1
Vs01b bulk01b 0 0
Xr01b drive01b 0 bulk01b nplus_u r_length=18u r_width=3u dtemp=0 s=2
* pplus_u
Vp02a drive02a 0 {vdrive} ac 1
Vs02a bulk02a 0 0.8
Xr02a drive02a 0 bulk02a pplus_u r_length=10u r_width=2u
Vp02b drive02b 0 {vdrive} ac 1
Vs02b bulk02b 0 0.8
Xr02b drive02b 0 bulk02b pplus_u r_length=18u r_width=3u dtemp=0 s=2
* nplus_s
Vp03a drive03a 0 {vdrive} ac 1
Vs03a bulk03a 0 0
Xr03a drive03a 0 bulk03a nplus_s r_length=10u r_width=2u
Vp03b drive03b 0 {vdrive} ac 1
Vs03b bulk03b 0 0
Xr03b drive03b 0 bulk03b nplus_s r_length=18u r_width=3u dtemp=0 s=2
* pplus_s
Vp04a drive04a 0 {vdrive} ac 1
Vs04a bulk04a 0 0.8
Xr04a drive04a 0 bulk04a pplus_s r_length=10u r_width=2u
Vp04b drive04b 0 {vdrive} ac 1
Vs04b bulk04b 0 0.8
Xr04b drive04b 0 bulk04b pplus_s r_length=18u r_width=3u dtemp=0 s=2
* nwell
Vp05a drive05a 0 {vdrive} ac 1
Vs05a bulk05a 0 0
Xr05a drive05a 0 bulk05a nwell r_length=10u r_width=2u
Vp05b drive05b 0 {vdrive} ac 1
Vs05b bulk05b 0 0
Xr05b drive05b 0 bulk05b nwell r_length=18u r_width=3u dtemp=0 s=2
* npolyf_u
Vp06a drive06a 0 {vdrive} ac 1
Vs06a bulk06a 0 0
Xr06a drive06a 0 bulk06a npolyf_u r_length=10u r_width=2u
Vp06b drive06b 0 {vdrive} ac 1
Vs06b bulk06b 0 0
Xr06b drive06b 0 bulk06b npolyf_u r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_u
Vp07a drive07a 0 {vdrive} ac 1
Vs07a bulk07a 0 0
Xr07a drive07a 0 bulk07a ppolyf_u r_length=10u r_width=2u
Vp07b drive07b 0 {vdrive} ac 1
Vs07b bulk07b 0 0
Xr07b drive07b 0 bulk07b ppolyf_u r_length=18u r_width=3u dtemp=0 s=2
* npolyf_s
Vp08a drive08a 0 {vdrive} ac 1
Vs08a bulk08a 0 0
Xr08a drive08a 0 bulk08a npolyf_s r_length=10u r_width=2u
Vp08b drive08b 0 {vdrive} ac 1
Vs08b bulk08b 0 0
Xr08b drive08b 0 bulk08b npolyf_s r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_s
Vp09a drive09a 0 {vdrive} ac 1
Vs09a bulk09a 0 0
Xr09a drive09a 0 bulk09a ppolyf_s r_length=10u r_width=2u
Vp09b drive09b 0 {vdrive} ac 1
Vs09b bulk09b 0 0
Xr09b drive09b 0 bulk09b ppolyf_s r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_u_1k
Vp10a drive10a 0 {vdrive} ac 1
Vs10a bulk10a 0 0
Xr10a drive10a 0 bulk10a ppolyf_u_1k r_length=10u r_width=2u
Vp10b drive10b 0 {vdrive} ac 1
Vs10b bulk10b 0 0
Xr10b drive10b 0 bulk10b ppolyf_u_1k r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_u_2k
Vp11a drive11a 0 {vdrive} ac 1
Vs11a bulk11a 0 0
Xr11a drive11a 0 bulk11a ppolyf_u_2k r_length=10u r_width=2u
Vp11b drive11b 0 {vdrive} ac 1
Vs11b bulk11b 0 0
Xr11b drive11b 0 bulk11b ppolyf_u_2k r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_u_1k_6p0
Vp12a drive12a 0 {vdrive} ac 1
Vs12a bulk12a 0 0
Xr12a drive12a 0 bulk12a ppolyf_u_1k_6p0 r_length=10u r_width=2u
Vp12b drive12b 0 {vdrive} ac 1
Vs12b bulk12b 0 0
Xr12b drive12b 0 bulk12b ppolyf_u_1k_6p0 r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_u_2k_6p0
Vp13a drive13a 0 {vdrive} ac 1
Vs13a bulk13a 0 0
Xr13a drive13a 0 bulk13a ppolyf_u_2k_6p0 r_length=10u r_width=2u
Vp13b drive13b 0 {vdrive} ac 1
Vs13b bulk13b 0 0
Xr13b drive13b 0 bulk13b ppolyf_u_2k_6p0 r_length=18u r_width=3u dtemp=0 s=2
* ppolyf_u_3k
Vp14a drive14a 0 {vdrive} ac 1
Vs14a bulk14a 0 0
Xr14a drive14a 0 bulk14a ppolyf_u_3k r_length=10u r_width=2u
Vp14b drive14b 0 {vdrive} ac 1
Vs14b bulk14b 0 0
Xr14b drive14b 0 bulk14b ppolyf_u_3k r_length=18u r_width=3u dtemp=0 s=2
* rm1
Vp15a drive15a 0 {vdrive} ac 1
Xr15a drive15a 0 rm1 r_length=10u r_width=2u
Vp15b drive15b 0 {vdrive} ac 1
Xr15b drive15b 0 rm1 r_length=18u r_width=3u dtemp=0 s=2
* rm2
Vp16a drive16a 0 {vdrive} ac 1
Xr16a drive16a 0 rm2 r_length=10u r_width=2u
Vp16b drive16b 0 {vdrive} ac 1
Xr16b drive16b 0 rm2 r_length=18u r_width=3u dtemp=0 s=2
* rm3
Vp17a drive17a 0 {vdrive} ac 1
Xr17a drive17a 0 rm3 r_length=10u r_width=2u
Vp17b drive17b 0 {vdrive} ac 1
Xr17b drive17b 0 rm3 r_length=18u r_width=3u dtemp=0 s=2
* rm4
Vp18a drive18a 0 {vdrive} ac 1
Xr18a drive18a 0 rm4 r_length=10u r_width=2u
Vp18b drive18b 0 {vdrive} ac 1
Xr18b drive18b 0 rm4 r_length=18u r_width=3u dtemp=0 s=2
* tm6k
Vp19a drive19a 0 {vdrive} ac 1
Xr19a drive19a 0 tm6k r_length=10u r_width=2u
Vp19b drive19b 0 {vdrive} ac 1
Xr19b drive19b 0 tm6k r_length=18u r_width=3u dtemp=0 s=2
* tm9k
Vp20a drive20a 0 {vdrive} ac 1
Xr20a drive20a 0 tm9k r_length=10u r_width=2u
Vp20b drive20b 0 {vdrive} ac 1
Xr20b drive20b 0 tm9k r_length=18u r_width=3u dtemp=0 s=2
* tm11k
Vp21a drive21a 0 {vdrive} ac 1
Xr21a drive21a 0 tm11k r_length=10u r_width=2u
Vp21b drive21b 0 {vdrive} ac 1
Xr21b drive21b 0 tm11k r_length=18u r_width=3u dtemp=0 s=2
* tm30k
Vp22a drive22a 0 {vdrive} ac 1
Xr22a drive22a 0 tm30k r_length=10u r_width=2u
Vp22b drive22b 0 {vdrive} ac 1
Xr22b drive22b 0 tm30k r_length=18u r_width=3u dtemp=0 s=2
* eFuse in the native resistor closure.
Vpfo drivefo 0 {vdrive} ac 1
Vpfz drivefz 0 {vdrive} ac 1
Vpfb drivefb 0 {vdrive} ac 1
Vpfe drivefe 0 {vdrive} ac 1
Xro drivefo 0 efuse
Xrz drivefz 0 efuse pblow=0
Xrb drivefb 0 efuse pblow=1
Xre drivefe 0 efuse pblow={2-1}
.end
