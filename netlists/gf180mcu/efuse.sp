Independent native GF180MCU eFuse witnesses
.lib sm141064.spice efuse
.temp 27
.param vdrive=0.1
Vpfo drivefo 0 {vdrive} ac 1
Vpfz drivefz 0 {vdrive} ac 1
Vpfb drivefb 0 {vdrive} ac 1
Vpfe drivefe 0 {vdrive} ac 1
Xro drivefo 0 efuse
Xrz drivefz 0 efuse pblow=0
Xrb drivefb 0 efuse pblow=1
Xre drivefe 0 efuse pblow={2-1}
.end
