import Volume from "../Volume.js";

export function isValidZSlice(volume: Volume, slice: number): boolean {
  return slice >= 0 && slice < volume.imageInfo.volumeSize.z;
}
