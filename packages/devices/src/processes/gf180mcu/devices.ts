import type { ProcessDevices } from "../registry.js";
import { gf180MosDevices } from "./mos.js";
import { gf180Resistors } from "./resistors.js";
import { gf180Efuse } from "./efuse.js";
import { gf180Capacitors } from "./capacitors.js";
import { bipolarDevices } from "./bipolar.js";
import { gf180Diodes } from "./diodes.js";

const processDevices: ProcessDevices = {
  devices: [
    ...gf180MosDevices,
    ...gf180Resistors,
    gf180Efuse,
    ...gf180Capacitors,
    ...bipolarDevices,
    ...gf180Diodes,
  ],
};
export default processDevices;
