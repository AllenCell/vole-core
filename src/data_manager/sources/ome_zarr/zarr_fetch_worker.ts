import * as zarr from "zarrita";

import { task } from "../../task_pool/runner.js";
import { NumberType } from "../../../types.js";

const stores = new Map<string, zarr.FetchStore>();
const getStore = (url: string): zarr.FetchStore => {
  const cachedStore = stores.get(url);
  if (cachedStore !== undefined) {
    return cachedStore;
  }

  const store = new zarr.FetchStore(url);
  stores.set(url, store);
  return store;
};

const arrays = new Map<string, zarr.Array<NumberType>>();
const getArray = async (url: string, path: string): Promise<zarr.Array<NumberType>> => {
  const key = url + path;
  const cachedArray = arrays.get(key);
  if (cachedArray !== undefined) {
    return cachedArray;
  }

  const store = getStore(url);
  const location = zarr.root(store).resolve(path);
  const array = (await zarr.open(location, { kind: "array" })) as zarr.Array<NumberType>;
  arrays.set(key, array);
  return array;
};

export const zarrGetTask = task("zarrGet", async (url: string, path: string, coords: number[]) => {
  const array = await getArray(url, path);
  const { data } = await array.getChunk(coords);
  return { result: data, transfer: [data.buffer] };
});
