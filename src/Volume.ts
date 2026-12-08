import { Vector3 } from "three";

import Channel from "./Channel.js";
import Histogram from "./Histogram.js";
import { Lut } from "./Lut.js";
import { getColorByChannelIndex } from "./constants/colors.js";
import { cloneLoadSpec, defaultLoadSpec, LoadSpec, regionToBox3, type VolumeLoader } from "./loaders/VolumeLoader.js";
import { pickLevelToLoadUnscaled } from "./loaders/VolumeLoaderUtils.js";
import type { NumberType, TypedArray } from "./types.js";
import { CImageInfo, createDefaultMetadata, defaultImageInfo, type ImageInfo } from "./ImageInfo.js";
import type { VolumeDims } from "./VolumeDims.js";
import EventDispatcher from "./EventDispatcher.js";

type VolumeEvent<T = object> = T & { volume: Volume };

/**
 * The map of all events fired by {@linkcode Volume}. See its documentation for details of event behavior.
 *
 * Retrieve the payload of a specific event using brackets and the event name, like so: `VolumeEvents["loadEnd"]`.
 */
export type VolumeEvents = {
  /**
   * Fires when the {@linkcode Volume} begins loading new data for any reason, including explicit requests with
   * {@linkcode Volume.load} or automatic loads triggered by settings changes like time point, enabled channels, etc.
   */
  loadStart: { volume: Volume };
  /** Fires when the channel with index `channelIndex` has finished loading. */
  loadChannel: VolumeEvent<{ channelIndex: number }>;
  /** Fires when all channels in a request have finished loading. */
  loadEnd: VolumeEvent;
  /** Fires when data loading fails with an error. */
  loadError: VolumeEvent<{ error: unknown }>;
  /** Fires when a new channel with index `channelIndex` is added to the {@linkcode Volume}. */
  channelAdded: VolumeEvent<{ channelIndex: number }>;
  /** Fires when a channel with index `channelIndex` is removed from the {@linkcode Volume}. */
  channelRemoved: VolumeEvent<{ channelIndex: number }>;
};

/**
 * A renderable multichannel volume image with 8-bits per channel intensity values.
 *
 * ## Events
 *
 * `Volume` is an {@linkcode EventDispatcher}. It fires the following events:
 * - `loadStart` is fired when the `Volume` begins loading new data for any reason, including explicit requests with
 *   {@linkcode load} or automatic loads triggered by settings changes like time point, enabled channels, etc.
 * - `loadChannel` is fired when a specific channel has finished loading. Its payload contains the numeric property
 *   `channelIndex` that indicates the specific channel to which it applies.
 * - `loadEnd` is fired when all channels in a load (from `loadSpec.channels`) have finished loading.
 * - `loadError` is fired when data loading fails with an error. Its payload contains the property `error`, containing
 *   the error thrown during loading.
 * - `channelAdded` is fired when a new channel is added to the `Volume`. Its payload contains the property
 *   `channelIndex` containing the numeric index of the added channel.
 * - `channelRemoved` is fired when a channel is removed from the `Volume`. Its payload contains the property
 *   `channelIndex` containing the numeric index of the removed channel.
 *
 * In addition to any payload specified above, all events include the property `volume`, which points to the `Volume`
 * that fired the event.
 *
 * TypeScript users can use the {@linkcode VolumeEvents} type to get the payload types of any of the above events.
 */
export default class Volume extends EventDispatcher<VolumeEvents> {
  public imageInfo: CImageInfo;
  public loadSpec: Required<LoadSpec>;
  public loader?: VolumeLoader;
  /** `LoadSpec` representing the minimum data required to display what's in the viewer (subregion, channels, etc.).
   * Used to intelligently issue load requests whenever required by a state change. Modify with `updateRequiredData`.
   */
  public loadSpecRequired: Required<LoadSpec>;
  public imageMetadata: Record<string, unknown>;

  public channels: Channel[];
  public numChannels: number;
  public channelNames: string[];
  public channelColorsDefault: [number, number, number][];

  /**
   * The maximum of the measurements of 3 axes in physical units.
   *
   * Equivalent to `Math.max(physicalSize.x, physicalSize.y, physicalSize.z)`.
   */
  public physicalScale: number;
  /**
   * The size of a voxel in the original level 0 volume in real-world (physical)
   * units (e.g. μm).
   */
  public physicalPixelSize: Vector3;
  /**
   * The dimensions of the whole volume (not accounting for subregion) in
   * real-world (physical) units. Equivalent to `imageInfo.originalSize *
   * physicalPixelSize`.
   */
  public physicalSize: Vector3;
  /**
   * Physical size of the whole volume (not accounting for subregion) normalized
   * along the largest axis, so that all dimensions are `<= 1`.
   *
   * Example: If the physical size is `[100, 50, 25]` μm, then the
   * normPhysicalSize will be `[1, 0.5, 0.25]`.
   */
  public normPhysicalSize: Vector3;
  public normRegionSize: Vector3;
  public normRegionOffset: Vector3;
  public physicalUnitSymbol: string;
  public tickMarkPhysicalLength: number;

  private loaded: boolean;

  constructor(loader?: VolumeLoader, spec: LoadSpec = new LoadSpec()) {
    super();
    this.loaded = false;
    let adjustedSpec: Partial<LoadSpec> | undefined = undefined;
    if (loader !== undefined) {
      const { imageInfo, loadSpec } = loader.getImageInfo(spec);
      adjustedSpec = cloneLoadSpec(loadSpec);
      this.imageInfo = new CImageInfo(imageInfo);
      this.loader = loader;
    } else {
      this.imageInfo = new CImageInfo(defaultImageInfo());
    }
    this.loadSpec = {
      ...defaultLoadSpec(),
      channels: Array.from({ length: this.imageInfo.numChannels }, (_val, idx) => idx),
      ...adjustedSpec,
    };
    this.loadSpecRequired = cloneLoadSpec(this.loadSpec);
    this.imageMetadata = createDefaultMetadata(this.imageInfo.imageInfo);

    this.normRegionSize = new Vector3(1, 1, 1);
    this.normRegionOffset = new Vector3(0, 0, 0);
    this.physicalSize = new Vector3(1, 1, 1);
    this.physicalScale = 1;
    this.normPhysicalSize = new Vector3(1, 1, 1);
    this.physicalPixelSize = this.imageInfo.physicalPixelSize;
    this.tickMarkPhysicalLength = 1;
    this.setVoxelSize(this.physicalPixelSize);

    this.numChannels = this.imageInfo.numChannels;
    this.channelNames = this.imageInfo.channelNames.slice();
    this.channelColorsDefault = this.imageInfo.channelColors
      ? this.imageInfo.channelColors.map((color, index) => color ?? getColorByChannelIndex(index))
      : this.channelNames.map((name, index) => getColorByChannelIndex(index));
    // fill in gaps
    if (this.channelColorsDefault.length < this.imageInfo.numChannels) {
      for (let i = this.channelColorsDefault.length - 1; i < this.imageInfo.numChannels; ++i) {
        this.channelColorsDefault[i] = getColorByChannelIndex(i);
      }
    }

    this.channels = [];
    for (let i = 0; i < this.imageInfo.numChannels; ++i) {
      const channel = new Channel(this.channelNames[i]);
      this.channels.push(channel);
      // TODO pass in channel constructor...
      channel.dims = this.imageInfo.subregionSize.toArray();
    }

    this.physicalUnitSymbol = this.imageInfo.spatialUnit;
  }

  private setUnloaded() {
    this.loaded = false;
    this.channels.forEach((channel) => {
      channel.loaded = false;
    });
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  updateDimensions() {
    const { volumeSize, subregionSize, subregionOffset } = this.imageInfo;

    this.setVoxelSize(this.physicalPixelSize);

    this.normRegionSize = subregionSize.clone().divide(volumeSize);
    this.normRegionOffset = subregionOffset.clone().divide(volumeSize);
  }

  updateChannelCount() {
    while (this.channels.length > this.imageInfo.numChannels) {
      const channelIndex = this.channels.length - 1;
      const removedChannel = this.channels.pop();
      removedChannel?.dispose();
      this.dispatchEvent({ type: "channelRemoved", volume: this, channelIndex });
    }

    while (this.channels.length < this.imageInfo.numChannels) {
      const name = this.imageInfo.channelNames[this.channels.length];
      this.appendEmptyChannel(name);
    }

    this.channelNames = this.imageInfo.channelNames.slice();
  }

  /** Returns `true` iff differences between `loadSpec` and `loadSpecRequired` indicate new data *must* be loaded. */
  private mustLoadNewData(): boolean {
    const { loadSpec, loadSpecRequired } = this;
    const currentRegion = regionToBox3(loadSpec.subregion);
    const requiredRegion = regionToBox3(loadSpecRequired.subregion);
    return (
      loadSpec.useExplicitLevel !== loadSpecRequired.useExplicitLevel || // explicit vs automatic level changed
      loadSpec.time !== loadSpecRequired.time || // time point changed
      !currentRegion.containsBox(requiredRegion) || // new subregion not contained in old
      (loadSpecRequired.channels ?? []).some((channel) => !(loadSpec.channels ?? []).includes(channel)) // new channel(s)
    );
  }

  /**
   * Returns `true` iff differences between `loadSpec` and `loadSpecRequired` indicate a new load *may* get a
   * different scale level than is currently loaded.
   *
   * This checks for changes in properties that *can*, but do not *always*, change the scale level the loader picks.
   * For example, a smaller `subregion` *may* mean a higher scale level will fit within memory constraints, or it may
   * not. A higher `scaleLevelBias` *may* nudge the volume into a higher scale level, or we may already be at the max
   * imposed by `multiscaleLevel`.
   */
  private mayLoadNewScaleLevel(): boolean {
    const { loadSpec, loadSpecRequired } = this;
    const currentRegion = regionToBox3(loadSpec.subregion);
    const requiredRegion = regionToBox3(loadSpecRequired.subregion);
    return (
      !currentRegion.equals(requiredRegion) ||
      loadSpecRequired.maxAtlasEdge !== loadSpec.maxAtlasEdge ||
      loadSpecRequired.multiscaleLevel !== loadSpec.multiscaleLevel ||
      loadSpecRequired.scaleLevelBias !== loadSpec.scaleLevelBias
    );
  }

  async getDimsZYX(): Promise<[number, number, number][] | undefined> {
    // Loaders should cache loaded dimensions so that this call blocks no more than once per valid `LoadSpec`.
    const dims = await this.loadScaleLevelDims();
    return dims?.map(({ shape }): [number, number, number] => [shape[2], shape[3], shape[4]]);
  }

  /** Call on any state update that may require new data to be loaded (subregion, enabled channels, time, etc.) */
  async updateRequiredData(required: Partial<LoadSpec>): Promise<void> {
    this.loadSpecRequired = { ...this.loadSpecRequired, ...required };
    let shouldReload = this.mustLoadNewData();

    // If we're not reloading due to required data changes, check if we should load a new scale level
    if (!shouldReload && this.mayLoadNewScaleLevel()) {
      const dimsZYX = await this.getDimsZYX();
      if (dimsZYX) {
        // Determine which scale level *would* be loaded, and see if it's different than what we have
        const levelToLoad = pickLevelToLoadUnscaled(this.loadSpecRequired, dimsZYX);
        shouldReload = this.imageInfo.multiscaleLevel !== levelToLoad;
      }
    }

    if (shouldReload) {
      await this.load();
    }
  }

  /**
   * Returns whether two scale-level biases would select different resolution levels.
   * Returns false if dimensions cannot be loaded.
   */
  async biasesSelectDifferentLevels(): Promise<boolean> {
    const dimsZYX = await this.getDimsZYX();
    if (!dimsZYX) return false;
    const unbiased = pickLevelToLoadUnscaled({ ...this.loadSpecRequired, scaleLevelBias: 0 }, dimsZYX);
    const withBias = pickLevelToLoadUnscaled(this.loadSpecRequired, dimsZYX);
    return unbiased !== withBias;
  }

  private async loadScaleLevelDims(): Promise<VolumeDims[] | undefined> {
    try {
      return this.loader?.getDims(this.loadSpecRequired);
    } catch (error) {
      this.dispatchEvent({ type: "loadError", volume: this, error });
      return undefined;
    }
  }

  /** Called early in the data load cycle, when metadata about the incoming image is loaded. */
  private updateMetadata(imageInfo?: ImageInfo, loadSpec?: LoadSpec): void {
    if (imageInfo) {
      // `ImageInfo` has no non-trivial optional properties, so we can replace it entirely
      this.imageInfo = new CImageInfo(imageInfo);
      this.imageMetadata = { ...this.imageMetadata, ...createDefaultMetadata(imageInfo) };
      this.updateDimensions();
      this.updateChannelCount();
    }
    // `LoadSpec` has many optional properties and `this.loadSpec` has type `Required<LoadSpec>`, so we have to merge
    this.loadSpec = { ...this.loadSpec, ...loadSpec };
  }

  private onChannelData(
    channelIndexes: number[],
    types: NumberType[],
    arrs: TypedArray[],
    ranges: [number, number][],
    atlasDims?: [number, number]
  ): void {
    channelIndexes.forEach((channelIndex, i) => {
      const dtype = types[i];
      const data = arrs[i];
      const range = ranges[i];
      const time = this.loadSpec.time;
      if (atlasDims !== undefined) {
        const [width, height] = atlasDims;
        this.setChannelDataFromAtlas(channelIndex, data, width, height, range, dtype, time);
      } else {
        this.setChannelDataFromVolume(channelIndex, data, range, dtype, time);
      }
    });
  }

  setLoader(loader: VolumeLoader, spec?: Partial<LoadSpec>): void {
    const infoSpec = { ...this.loadSpecRequired, ...spec };
    this.loader = loader;
    const { loadSpec, imageInfo } = loader.getImageInfo(infoSpec);
    this.imageInfo.imageInfo = imageInfo;
    this.imageMetadata = createDefaultMetadata(imageInfo);
    const maxTime = imageInfo.multiscaleLevelDims[imageInfo.multiscaleLevel].shape[0] - 1;
    const adjustedSpec = {
      ...loadSpec,
      channels: loadSpec.channels?.filter((i) => i < imageInfo.channelNames.length) ?? [],
      time: Math.max(0, Math.min(maxTime, loadSpec.time)),
    };
    this.loadSpecRequired = { ...this.loadSpecRequired, ...adjustedSpec };
    this.loadSpec = cloneLoadSpec(this.loadSpecRequired);
  }

  /**
   * Loads new data as specified in `this.loadSpecRequired`. Clones `loadSpecRequired` into `loadSpec` to indicate
   * that the data that *must* be loaded is now the data that *has* been loaded.
   */
  async load(loadSpec?: Partial<LoadSpec>): Promise<void> {
    this.setUnloaded();
    this.loadSpec = cloneLoadSpec(this.loadSpecRequired);
    if (loadSpec) {
      this.loadSpec = { ...this.loadSpec, ...loadSpec };
    }

    this.dispatchEvent({ type: "loadStart", volume: this });

    try {
      await this.loader?.loadData(
        this.imageInfo.imageInfo,
        this.loadSpec,
        this.updateMetadata.bind(this),
        this.onChannelData.bind(this)
      );
    } catch (error) {
      this.dispatchEvent({ type: "loadError", volume: this, error });
      throw error;
    }
  }

  // we calculate the physical size of the volume (voxels*pixel_size)
  // and then normalize to the max physical dimension
  // NOTE: This function MUST be called to set up some important dimensional info
  setVoxelSize(size: Vector3): void {
    // only set the data if it is > 0.  zero is not an allowed value.
    size.x = size.x > 0 ? size.x : 1.0;
    size.y = size.y > 0 ? size.y : 1.0;
    size.z = size.z > 0 ? size.z : 1.0;
    this.physicalPixelSize = size;

    this.physicalSize = this.imageInfo.originalSize.clone().multiply(this.physicalPixelSize);
    // Volume is scaled such that its largest physical dimension is 1 world unit - save that dimension for conversions
    this.physicalScale = Math.max(this.physicalSize.x, this.physicalSize.y, this.physicalSize.z);
    // Compute the volume's max extent - scaled to max dimension.
    this.normPhysicalSize = this.physicalSize.clone().divideScalar(this.physicalScale);
    // While we're here, pick a power of 10 that divides into our max dimension a reasonable number of times
    // and save it to be the length of tick marks in 3d.
    this.tickMarkPhysicalLength = 10 ** Math.floor(Math.log10(this.physicalScale / 2));
  }

  setUnitSymbol(symbol: string): void {
    this.physicalUnitSymbol = symbol;
  }

  /** Computes the center of the volume subset */
  getContentCenter(): Vector3 {
    // center point: (normRegionSize / 2 + normRegionOffset - 0.5) * normPhysicalSize;
    return this.normRegionSize
      .clone()
      .divideScalar(2)
      .add(this.normRegionOffset)
      .subScalar(0.5)
      .multiply(this.normPhysicalSize);
  }

  cleanup(): void {
    // no op
  }

  getChannel(channelIndex: number): Channel {
    return this.channels[channelIndex];
  }

  onChannelLoaded(channelIndex: number): void {
    this.dispatchEvent({ type: "loadChannel", volume: this, channelIndex });
    // check to see if all channels are now loaded, and fire an event
    if (this.loadSpec.channels.every((channelIndex) => this.channels[channelIndex].loaded)) {
      this.loaded = true;
      this.dispatchEvent({ type: "loadEnd", volume: this });
    }
  }

  /**
   * Assign volume data via a 2d array containing the z slices as tiles across it.  Assumes that the incoming data is consistent with the image's pre-existing imageInfo tile metadata.
   * @param {number} channelIndex
   * @param {Uint8Array} atlasdata
   * @param {number} atlaswidth
   * @param {number} atlasheight
   */
  setChannelDataFromAtlas(
    channelIndex: number,
    atlasdata: TypedArray<NumberType>,
    atlaswidth: number,
    atlasheight: number,
    range: [number, number],
    dtype: NumberType = "uint8",
    time = 0
  ): void {
    this.channels[channelIndex].setFromAtlas(
      atlasdata,
      atlaswidth,
      atlasheight,
      dtype,
      range[0],
      range[1],
      this.imageInfo.subregionSize,
      time
    );
    this.onChannelLoaded(channelIndex);
  }

  // ASSUMES that this.channelData.options is already set and incoming data is consistent with it
  /**
   * Assign volume data as a 3d array ordered x,y,z. The xy size must be equal to tilewidth*tileheight from the imageInfo used to construct this Volume.  Assumes that the incoming data is consistent with the image's pre-existing imageInfo tile metadata.
   * @param {number} channelIndex
   * @param {Uint8Array} volumeData
   */
  setChannelDataFromVolume(
    channelIndex: number,
    volumeData: TypedArray<NumberType>,
    range: [number, number],
    dtype: NumberType = "uint8",
    time = 0
  ): void {
    const { subregionSize, atlasTileDims } = this.imageInfo;
    this.channels[channelIndex].setFromVolumeData(
      volumeData,
      subregionSize.x,
      subregionSize.y,
      subregionSize.z,
      atlasTileDims.x * subregionSize.x,
      atlasTileDims.y * subregionSize.y,
      range[0],
      range[1],
      dtype,
      time
    );
    this.onChannelLoaded(channelIndex);
  }

  // TODO: decide if this should update imageInfo or not. For now, leave imageInfo alone as the "original" data
  /**
   * Add a new channel ready to receive data from one of the setChannelDataFrom* calls.
   * Name and color will be defaulted if not provided. For now, leave imageInfo alone as the "original" data
   * @param {string} name
   * @param {Array.<number>} color [r,g,b]
   */
  appendEmptyChannel(name: string, color?: [number, number, number]): number {
    const channelIndex = this.channels.length;
    const chname = name || "channel_" + channelIndex;
    const chcolor = color || getColorByChannelIndex(channelIndex);
    this.numChannels += 1;
    this.channelNames.push(chname);
    this.channelColorsDefault.push(chcolor);

    this.channels.push(new Channel(chname));

    this.dispatchEvent({ type: "channelAdded", volume: this, channelIndex });

    return channelIndex;
  }

  /**
   * Get a value from the volume data
   * @return {number} the intensity value from the given channel at the given xyz location
   * @param {number} c The channel index
   * @param {number} x
   * @param {number} y
   * @param {number} z
   */
  getIntensity(c: number, x: number, y: number, z: number): number {
    return this.channels[c].getIntensity(x, y, z);
  }

  /**
   * Get the 256-bin histogram for the given channel
   * @return {Histogram} the histogram
   * @param {number} c The channel index
   */
  getHistogram(c: number): Histogram {
    return this.channels[c].getHistogram();
  }

  /**
   * Set the lut for the given channel
   * @param {number} c The channel index
   * @param {Array.<number>} lut The lut as a 256 element array
   */
  setLut(c: number, lut: Lut): void {
    this.channels[c].setLut(lut);
  }

  /**
   * Set the color palette for the given channel
   * @param {number} c The channel index
   * @param {Array.<number>} palette The colors as a 256 element array * RGBA
   */
  setColorPalette(c: number, palette: Uint8Array): void {
    this.channels[c].setColorPalette(palette);
  }

  /**
   * Set the color palette alpha multiplier for the given channel.
   * This will blend between the ordinary color lut and this colorPalette lut.
   * @param {number} c The channel index
   * @param {number} alpha The alpha value as a number from 0 to 1
   */
  setColorPaletteAlpha(c: number, alpha: number): void {
    this.channels[c].setColorPaletteAlpha(alpha);
  }

  /**
   * Return the intrinsic rotation associated with this volume (radians)
   * @return {Array.<number>} the xyz Euler angles (radians)
   */
  getRotation(): [number, number, number] {
    // default axis order is XYZ
    return this.imageInfo.transform.rotation.toArray();
  }

  /**
   * Return the intrinsic translation (pivot center delta) associated with this volume, in normalized volume units
   * @return {Array.<number>} the xyz translation in normalized volume units
   */
  getTranslation(): [number, number, number] {
    return this.voxelsToWorldSpace(this.imageInfo.transform.translation.toArray());
  }

  /**
   * Return a translation in normalized volume units, given a translation in image voxels
   * @return {Array.<number>} the xyz translation in normalized volume units
   */
  voxelsToWorldSpace(xyz: [number, number, number]): [number, number, number] {
    // ASSUME: xyz is in original (level 0) image voxels, compatible with physicalPixelSize.
    // account for pixel_size and normalized scaling in the threejs volume representation we're using
    const m = 1.0 / Math.max(this.physicalSize.x, Math.max(this.physicalSize.y, this.physicalSize.z));
    return new Vector3().fromArray(xyz).multiply(this.physicalPixelSize).multiplyScalar(m).toArray();
  }
}
