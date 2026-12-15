import {
  AmbientLight,
  Vector3,
  Object3D,
  SpotLight,
  DirectionalLight,
  Euler,
  Scene,
  Color,
  Light as ThreeLight,
  Matrix4,
} from "three";
import { Pane } from "tweakpane";

import { CameraState, MESH_LAYER, ThreeJsPanel } from "./ThreeJsPanel.js";
import lightSettings from "./constants/lights.js";
import VolumeDrawable from "./VolumeDrawable.js";
import { Light, AREA_LIGHT, SKY_LIGHT } from "./Light.js";
import Volume, { type VolumeEvents } from "./Volume.js";
import {
  type AxisName,
  type ColorizeFeature,
  type VolumeChannelDisplayOptions,
  type VolumeDisplayOptions,
  isOrthographicCamera,
  ViewportCorner,
  RenderMode,
} from "./types.js";
import { IDrawableObject } from "./drawables/IDrawableObject.js";
import { Axis } from "./types.js";
import { WorkerLoader } from "./workers/VolumeLoaderContext.js";
import Line3d from "./drawables/lines/Line3d.js";
import EventDispatcher from "./EventDispatcher.js";
import { wrapTweakpaneCall } from "./utils/TweakpaneWrapper.js";
import { sliceIndicesToPositions, slicePositionToIndex } from "./utils/num_utils.js";

// Constants are kept for compatibility reasons.
export const RENDERMODE_RAYMARCH = RenderMode.RAYMARCH;
export const RENDERMODE_PATHTRACE = RenderMode.PATHTRACE;

export interface View3dOptions {
  parentElement?: HTMLElement;
  useWebGL2?: boolean;
}

const allGlobalLoadingOptions = {
  numChunksToPrefetchAhead: 5,
  prefetchAlongNonPlayingAxis: false,
  throttleArrivingChannelData: true,
};

/**
 * The map of all events fired by {@linkcode View3d}.
 *
 * Retrieve the payload of a specific event using brackets and the event name, like so: `View3dEvents["render"]`.
 */
export type View3dEvents = {
  /** Fired when the canvas re-renders for any reason, including camera moves, settings changes, data loads, etc. */
  render: void;
  /**
   * Reports the current iteration count of the progressive path trace renderer. Fires when the canvas renders in
   * response to a render mode change, a new render iteration in path trace mode, or when path trace render progress is
   * reset by settings changes or camera moves.
   */
  renderIteration: { iteration: number; isPathtrace: boolean };
};

/**
 * The viewport and context that renders {@linkcode Volume}s.
 *
 * There are two ways to add its canvas to the document: pass a containing element on construction, or retrieve a DOM
 * element after construction using {@linkcode getDOMElement}:
 *
 * ```typescript
 * const container = document.querySelector("#viewer-container");
 *
 * // Pass a parent element...
 * const view3d = new View3d({ parentElement: container });
 *
 * // ...or retrieve the viewer element after construction.
 * const view3d = new View3d();
 * const viewElement = view3d.getDOMElement();
 * container.appendChild(viewElement);
 * ```
 *
 * Once you've created a `View3d`, use {@linkcode addVolume}/{@linkcode removeVolume} to add/remove an image to render.
 *
 * Most other methods on `View3d` set rendering options or options on the specified image.
 *
 * ## Events
 *
 * `View3d` is an {@linkcode EventDispatcher}. It fires events in response to canvas renders. See
 * {@linkcode View3dEvents} for more on the events it fires.
 */
export class View3d extends EventDispatcher<View3dEvents> {
  private canvas3d: ThreeJsPanel;
  private scene: Scene;
  private backgroundColor: Color;
  private pixelSamplingRate: number;
  private exposure: number;
  private volumeRenderMode: RenderMode.PATHTRACE | RenderMode.RAYMARCH;
  /**
   * @deprecated Will be removed in the next major version.
   * Use `View3d.addEventListener("render", (event) => { ... }) instead.
   */
  private renderListener?: () => void;
  /**
   * @deprecated Will be removed in the next major version.
   * Use `View3d.addEventListener("renderIteration", (event) => { ... }) instead.
   */
  private renderUpdateListener?: (iteration: number) => void;
  /**
   * @deprecated Will be removed in the next major version.
   * Use `Volume.addEventListener("loadError", (event) => { ... }) instead.
   */
  private loadErrorHandler?: (volume: Volume, error: unknown) => void;
  private image?: VolumeDrawable;

  private lights: Light[];
  private lightContainer: Object3D;
  private ambientLight: AmbientLight;
  private spotLight: SpotLight;
  private reflectedLight: DirectionalLight;
  private fillLight: DirectionalLight;

  private tweakpane: Pane | null;

  // Triple slice state
  private tripleSliceCallback?: (positions: [number, number, number]) => void;

  /**
   * @param {Object} options Optional options.
   * @param {boolean} options.useWebGL2 Default true
   * @param {HTMLElement} options.parentElement An optional element to which to append the viewer element on creation.
   *   The viewer will attempt to fill this element if provided.
   */
  constructor(options?: View3dOptions) {
    super();
    const useWebGL2 = options?.useWebGL2 === undefined ? true : options.useWebGL2;

    this.canvas3d = new ThreeJsPanel(options?.parentElement, useWebGL2);
    this.canvas3d.setOnRenderCallback(() => {
      this.dispatchEvent({ type: "render" });
      this.renderListener?.();
    });
    this.redraw = this.redraw.bind(this);
    this.onVolumeData = this.onVolumeData.bind(this);
    this.onVolumeLoadError = this.onVolumeLoadError.bind(this);
    this.onVolumeChannelAdded = this.onVolumeChannelAdded.bind(this);
    this.onVolumeChannelRemoved = this.onVolumeChannelRemoved.bind(this);
    this.scene = new Scene();
    this.backgroundColor = new Color(0x000000);
    this.lights = [];

    this.pixelSamplingRate = 0.75;
    this.exposure = 0.5;
    this.volumeRenderMode = RenderMode.RAYMARCH;

    window.addEventListener("resize", () => this.resize(null));

    this.lightContainer = new Object3D();
    this.ambientLight = new AmbientLight();
    this.spotLight = new SpotLight();
    this.reflectedLight = new DirectionalLight();
    this.fillLight = new DirectionalLight();
    this.buildScene();

    this.tweakpane = null;

    window.addEventListener("keydown", this.handleKeydown);
  }

  // prerender should be called on every redraw and should be the first thing done.
  preRender(): void {
    // TODO: if fps just updated and it's too low, do something:
    // if (this.canvas3d.timer.lastFPS < 7 && this.canvas3d.timer.lastFPS > 0 && this.canvas3d.timer.frames === 0) {
    // }

    const lightContainer = this.scene.getObjectByName("lightContainer");
    if (lightContainer) {
      lightContainer.rotation.setFromRotationMatrix(this.canvas3d.camera.matrixWorld);
    }
    // keep the ortho scale up to date.
    if (this.image && isOrthographicCamera(this.canvas3d.camera)) {
      const { top, zoom } = this.canvas3d.camera;
      this.image.setOrthoScale(Math.abs(top) / zoom);
      this.updateOrthoScaleBar(this.image.volume);
    }
  }

  private updateOrthoScaleBar(volume: Volume): void {
    this.canvas3d.updateOrthoScaleBar(volume.physicalScale, volume.imageInfo.spatialUnit);
  }

  private updatePerspectiveScaleBar(volume: Volume): void {
    this.canvas3d.updatePerspectiveScaleBar(volume.tickMarkPhysicalLength, volume.imageInfo.spatialUnit);
  }

  private updateTimestepIndicator(volume: Volume): void {
    const { times, timeScale, timeUnit } = volume.imageInfo;
    const currentTime = volume.loadSpec.time;
    this.canvas3d.updateTimestepIndicator(currentTime * timeScale, times * timeScale, timeUnit);
  }

  /**
   * Capture the contents of this canvas to a data url
   * @param {Object} dataurlcallback function to call when data url is ready; function accepts dataurl as string arg
   */
  capture(dataurlcallback: (name: string) => void): void {
    return this.canvas3d.requestCapture(dataurlcallback);
  }

  getDOMElement(): HTMLDivElement {
    return this.canvas3d.containerdiv;
  }

  getCanvasDOMElement(): HTMLCanvasElement {
    return this.canvas3d.renderer.domElement;
  }

  getCameraState(): CameraState {
    return this.canvas3d.getCameraState();
  }

  setCameraState(transform: Partial<CameraState>) {
    this.canvas3d.setCameraState(transform);
    this.redraw();
  }

  /**
   * Returns the view projection matrix, which transforms from world coordinates
   * to clip space coordinates.
   *
   * 3D coordinates within the camera's view frustum will be transformed to a
   * [-1, 1] range in the X and Y axes, and a [0, 1] range in the Z axis.
   */
  getViewProjectionMatrix(): Matrix4 {
    const camera = this.canvas3d.camera;
    return new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  }

  /**
   * Force a redraw.
   * @param synchronous If true, the redraw will be done synchronously. If false (default), the
   * redraw will be done asynchronously via `requestAnimationFrame`. Redraws should be done async
   * whenever possible for the best performance.
   */
  redraw(synchronous = false): void {
    if (synchronous) {
      this.canvas3d.onAnimationLoop();
    } else {
      this.canvas3d.redraw();
    }
  }

  /**
   * Sets a listener that will be called after the 3D canvas renders.
   * @deprecated Will be removed in the next major version. Use `addEventListener` to listen to the `render` event
   * instead.
   */
  setOnRenderCallback(callback: (() => void) | null | undefined): void {
    this.renderListener = callback === null ? undefined : callback;
  }

  unsetImage(): VolumeDrawable | undefined {
    if (this.image) {
      this.canvas3d.removeControlHandlers();
      this.canvas3d.animateFuncs = [];
      this.canvas3d.postMeshRenderFuncs = [];
      this.canvas3d.overlayRenderFuncs = [];
      this.scene.remove(this.image.sceneRoot);
    }
    return this.image;
  }

  /**
   * Add a new volume image to the viewer.
   *
   * (The viewer currently only supports a single image at a time - adding repeatedly, without removing in between, is
   * a potential resource leak)
   * @param {Volume} volume
   * @param {VolumeDisplayOptions} options
   */
  addVolume(volume: Volume, options?: VolumeDisplayOptions): void {
    volume.addEventListener("loadChannel", this.onVolumeData);
    volume.addEventListener("loadError", this.onVolumeLoadError);
    volume.addEventListener("channelAdded", this.onVolumeChannelAdded);
    volume.addEventListener("channelRemoved", this.onVolumeChannelRemoved);
    options = options || {};
    options.renderMode = this.volumeRenderMode;
    if (this.canvas3d.getViewMode() === Axis.XYZ || this.canvas3d.getViewMode() === Axis.NONE) {
      options.renderMode = this.volumeRenderMode;
    } else if (this.canvas3d.getViewMode() === Axis.TRIPLE) {
      options.renderMode = RenderMode.TRIPLE_SLICE;
    } else {
      options.renderMode = RenderMode.SLICE;
    }
    this.setImage(new VolumeDrawable(volume, options));
  }

  /**
   * Apply a set of display options to a given channel of a volume
   * @param {Volume} volume
   * @param {number} channelIndex the channel index
   * @param {VolumeChannelDisplayOptions} options
   */
  setVolumeChannelOptions(volume: Volume, channelIndex: number, options: VolumeChannelDisplayOptions): void {
    this.image?.setChannelOptions(channelIndex, options);
    this.redraw();
  }

  /**
   * Apply a set of display options to the given volume
   * @param {Volume} volume
   * @param {VolumeDisplayOptions} options
   */
  setVolumeDisplayOptions(volume: Volume, options: VolumeDisplayOptions): void {
    this.image?.setOptions(options);
    this.redraw();
  }

  /**
   * Remove a volume image from the viewer.  This will clean up the View3D's resources for the current volume
   * @param {Volume} volume
   */
  removeVolume(volume: Volume): void {
    const oldImage = this.unsetImage();
    if (oldImage) {
      oldImage.cleanup();
    }
    if (volume) {
      // assert oldImage.volume === volume!
      volume.removeEventListener("loadChannel", this.onVolumeData);
      volume.removeEventListener("loadError", this.onVolumeLoadError);
      volume.removeEventListener("channelAdded", this.onVolumeChannelAdded);
      volume.removeEventListener("channelRemoved", this.onVolumeChannelRemoved);
    }
  }

  /**
   * Remove all volume images from the viewer.
   */
  removeAllVolumes(): void {
    if (this.image) {
      this.removeVolume(this.image.volume);
    }
    this.image = undefined;
  }

  /**
   * @param {function} callback a function that will receive the number of render iterations when it changes
   * @deprecated Will be removed in the next major version. Use `addEventListener` to listen to the `renderUpdate`
   * event instead.
   */
  setRenderUpdateListener(callback: (iteration: number) => void): void {
    this.renderUpdateListener = callback;
  }

  // channels is an array of channel indices for which new data just arrived.
  onVolumeData({ volume, channelIndex }: VolumeEvents["loadChannel"]): void {
    if (this.image?.volume !== volume) {
      return;
    }
    this.image?.updateScale();
    this.image?.onChannelLoaded(channelIndex);
    if (volume.isLoaded() && this.tweakpane) {
      const tp = this.tweakpane;
      wrapTweakpaneCall(() => tp.refresh());
    }
  }

  // do fixups for when the volume has had a new empty channel added.
  onVolumeChannelAdded({ volume, channelIndex }: VolumeEvents["channelAdded"]): void {
    if (this.image?.volume !== volume) {
      return;
    }
    this.image?.onChannelAdded(channelIndex);
  }

  onVolumeChannelRemoved({ volume, channelIndex }: VolumeEvents["channelRemoved"]): void {
    if (this.image?.volume !== volume) {
      return;
    }
    this.image?.onChannelRemoved(channelIndex);
  }

  /** @deprecated use `Volume.addEventListener("loadError", ...)` instead */
  onVolumeLoadError({ volume, error }: VolumeEvents["loadError"]): void {
    if (this.image?.volume !== volume) {
      return;
    }
    this.loadErrorHandler?.(volume, error);
  }

  /** @deprecated use `Volume.addEventListener("loadError", ...)` instead */
  setLoadErrorHandler(handler: ((volume: Volume, error: unknown) => void) | undefined): void {
    this.loadErrorHandler = handler;
  }

  setTime(volume: Volume, time: number): Promise<void> {
    const timeClamped = Math.max(0, Math.min(time, volume.imageInfo.times - 1));
    const loadPromise = volume.updateRequiredData({ time: timeClamped });
    this.updateTimestepIndicator(volume);
    return loadPromise;
  }

  /**
   * Nudge the scale level loaded into this volume off the one chosen by the loader.
   * E.g. a bias of `1` will load 1 scale level lower than "ideal."
   */
  setScaleLevelBias(volume: Volume, scaleLevelBias: number): void {
    volume.updateRequiredData({ scaleLevelBias });
  }

  async enableScrubIndicator(volume: Volume): Promise<void> {
    const selectsDifferentLevel = await volume.biasesSelectDifferentLevels();
    this.canvas3d.setShowLowResIndicator(selectsDifferentLevel);
  }

  disableScrubIndicator(): void {
    this.canvas3d.setShowLowResIndicator(false);
  }

  /**
   * Assign a channel index as a mask channel (will multiply its color against the entire visible volume)
   * @param {Object} volume
   * @param {number} maskChannelIndex
   */
  setVolumeChannelAsMask(volume: Volume, maskChannelIndex: number): void {
    this.image?.setChannelAsMask(maskChannelIndex);
    this.redraw();
  }

  /**
   * @description Set the necessary data to colorize a segmentation channel, or turn off colorization.
   * @param volume The volume to set the colorize feature for
   * @param channelIndex The channel that will be colorized. This only makes sense for segmentation volumes.
   * @param featureInfo A collection of all parameters necessary to colorize the channel. Pass null to turn off colorization.
   */
  setChannelColorizeFeature(volume: Volume, channelIndex: number, featureInfo: ColorizeFeature | null): void {
    // TODO: Allow `featureInfo` to be `Partial<ColorizeFeature>` and only
    // update the provided fields.
    this.image?.setChannelColorizeFeature(channelIndex, featureInfo);
    this.image?.fuse();
    this.redraw();
  }

  /**
   * Set voxel dimensions - controls volume scaling. For example, the physical measurements of the voxels from a biological data set
   * @param {Object} volume
   * @param {number} values Array of x,y,z floating point values for the physical voxel size scaling
   * @param {string} unit The unit of `values`, if different than previous
   */
  setVoxelSize(volume: Volume, values: number[], unit?: string): void {
    if (this.image) {
      this.image.setVoxelSize(new Vector3().fromArray(values));

      if (unit) {
        this.image.volume.setUnitSymbol(unit);
      }

      this.updatePerspectiveScaleBar(this.image.volume);
    }
    this.redraw();
  }

  setRayStepSizes(volume: Volume, primary: number, secondary: number): void {
    this.image?.setRayStepSizes(primary, secondary);
    this.redraw();
  }

  setShowBoundingBox(volume: Volume, showBoundingBox: boolean): void {
    this.image?.setShowBoundingBox(showBoundingBox);
    this.canvas3d.setShowPerspectiveScaleBar(
      showBoundingBox && this.canvas3d.showOrthoScaleBar && this.volumeRenderMode !== RenderMode.PATHTRACE
    );
    this.redraw();
  }

  setBoundingBoxColor(volume: Volume, color: [number, number, number]): void {
    this.image?.setBoundingBoxColor(color);
    this.canvas3d.setPerspectiveScaleBarColor(color);
    this.redraw();
  }

  setBackgroundColor(color: [number, number, number]): void {
    const c = new Color().fromArray(color);
    this.backgroundColor = c;
    this.canvas3d.setClearColor(c, 1);
    this.redraw();
  }

  /**
   * Is an isosurface already created for this channel?
   * @param {Object} volume
   * @param {number} channel
   * @return true if there is currently a mesh isosurface for this channel
   */
  hasIsosurface(volume: Volume, channel: number): boolean {
    return this.image?.hasIsosurface(channel) || false;
  }

  /**
   * Save a channel's isosurface as a triangle mesh to either STL or GLTF2 format.  File will be named automatically, using image name and channel name.
   * @param {Object} volume
   * @param {number} channelIndex
   * @param {string} type Either 'GLTF' or 'STL'
   */
  saveChannelIsosurface(volume: Volume, channelIndex: number, type: string): void {
    this.image?.saveChannelIsosurface(channelIndex, type);
  }

  // Add a new volume image to the viewer.  The viewer currently only supports a single image at a time, and will return any prior existing image.
  setImage(img: VolumeDrawable): VolumeDrawable | undefined {
    const oldImage = this.unsetImage();

    this.image = img;

    const isPathtrace = this.volumeRenderMode === RenderMode.PATHTRACE;
    this.image.setRenderUpdateListener((iteration) => {
      this.dispatchEvent({ type: "renderIteration", iteration, isPathtrace });
      this.renderUpdateListener?.(iteration);
    });

    this.scene.add(img.sceneRoot);

    // new image picks up current settings
    this.image.setResolution(this.canvas3d.getWidth(), this.canvas3d.getHeight());
    this.image.setIsOrtho(isOrthographicCamera(this.canvas3d.camera));
    this.image.setBrightness(this.exposure);

    this.canvas3d.setControlHandlers(
      this.onStartControls.bind(this),
      this.onChangeControls.bind(this),
      this.onEndControls.bind(this)
    );

    this.canvas3d.animateFuncs.push(this.preRender.bind(this));
    this.canvas3d.animateFuncs.push(img.onAnimate.bind(img));
    // NOTE: `fillPickBuffer` MUST run after mesh rendering occurs. This is
    // because the pick buffer needs to access the `meshRenderTarget`'s depth
    // texture, but during a resize, the texture is disposed of and not
    // recreated until the next render.
    this.canvas3d.postMeshRenderFuncs.push(img.fillPickBuffer.bind(img));
    this.canvas3d.overlayRenderFuncs.push(img.drawContours.bind(img));

    this.updatePerspectiveScaleBar(img.volume);
    this.updateTimestepIndicator(img.volume);

    // If we're in triple-slice mode, re-run setCameraMode with the current mode to
    // re-establish the crosshair source coupling with the new image. The previous
    // image's TripleSliceVolume was just removed from the scene, so the canvas3d's
    // controls would otherwise keep hit-testing and updating a stale source,
    // breaking drag and double-click interaction.
    if (this.canvas3d.getViewMode() === Axis.TRIPLE) {
      this.setCameraMode(this.canvas3d.getViewMode().toUpperCase());
    }

    // redraw if not already in draw loop
    this.redraw();

    return oldImage;
  }

  onStartControls(): void {
    if (this.volumeRenderMode !== RenderMode.PATHTRACE) {
      // TODO: VR display requires a running renderloop
      this.canvas3d.startRenderLoop();
    }
    this.image?.onStartControls();
  }

  onChangeControls(): void {
    this.image?.onChangeControls();
  }

  onEndControls(): void {
    this.image?.onEndControls();
    // If we are pathtracing or autorotating, then keep rendering. Otherwise stop now.
    if (this.volumeRenderMode !== RenderMode.PATHTRACE && !this.canvas3d.controls.autoRotate) {
      // TODO: VR display requires a running renderloop
      this.canvas3d.stopRenderLoop();
    }
    // force a redraw.  This mainly fixes a bug with the way TrackballControls deals with wheel events.
    this.redraw();
  }

  buildScene(): void {
    this.scene = this.canvas3d.scene;

    // background color
    this.canvas3d.setClearColor(this.backgroundColor, 1.0);

    this.lights = [new Light(SKY_LIGHT), new Light(AREA_LIGHT)];

    this.lightContainer = new Object3D();
    this.lightContainer.name = "lightContainer";

    this.ambientLight = new AmbientLight(
      lightSettings.ambientLightSettings.color,
      lightSettings.ambientLightSettings.intensity
    );
    this.ambientLight.layers.enable(MESH_LAYER);
    this.lightContainer.add(this.ambientLight);

    // key light
    this.spotLight = new SpotLight(lightSettings.spotlightSettings.color, lightSettings.spotlightSettings.intensity);
    this.spotLight.position.set(
      lightSettings.spotlightSettings.position.x,
      lightSettings.spotlightSettings.position.y,
      lightSettings.spotlightSettings.position.z
    );
    this.spotLight.target = new Object3D(); // this.substrate;
    this.spotLight.angle = lightSettings.spotlightSettings.angle;
    this.spotLight.layers.enable(MESH_LAYER);

    this.lightContainer.add(this.spotLight);

    // reflect light
    this.reflectedLight = new DirectionalLight(lightSettings.reflectedLightSettings.color);
    this.reflectedLight.position.set(
      lightSettings.reflectedLightSettings.position.x,
      lightSettings.reflectedLightSettings.position.y,
      lightSettings.reflectedLightSettings.position.z
    );
    this.reflectedLight.castShadow = lightSettings.reflectedLightSettings.castShadow;
    this.reflectedLight.intensity = lightSettings.reflectedLightSettings.intensity;
    this.reflectedLight.layers.enable(MESH_LAYER);
    this.lightContainer.add(this.reflectedLight);

    // fill light
    this.fillLight = new DirectionalLight(lightSettings.fillLightSettings.color);
    this.fillLight.position.set(
      lightSettings.fillLightSettings.position.x,
      lightSettings.fillLightSettings.position.y,
      lightSettings.fillLightSettings.position.z
    );
    this.fillLight.castShadow = lightSettings.fillLightSettings.castShadow;
    this.fillLight.intensity = lightSettings.fillLightSettings.intensity;
    this.fillLight.layers.enable(MESH_LAYER);
    this.lightContainer.add(this.fillLight);

    this.scene.add(this.lightContainer);
  }

  // TODO: Change mode to an enum
  /**
   * Change the camera projection to look along an axis, or to view in a 3d perspective camera.
   * @param {string} mode Mode can be "3D", "XY" or "Z", "YZ" or "X", "XZ" or "Y", or "TRIPLE".
   *   3D is a perspective view, all single-axis modes are orthographic projections,
   *   and TRIPLE shows three linked orthographic slices (XY, YZ, XZ).
   */
  setCameraMode(mode: string): void {
    // setViewMode must be called before switchViewMode so that the TripleSliceVolume
    // is created (by VolumeDrawable) before ThreeJsPanel needs the source reference.
    this.image?.setViewMode(mode, this.volumeRenderMode);
    this.image?.setIsOrtho(mode.toUpperCase() !== "3D");

    // we need to set up a coupling between the canvas3d and the volumedrawable
    // for triple slice mode, so that the canvas3d can update the slice indices
    // in the volumedrawable when the user drags the crosshairs.
    if (mode.toUpperCase() === "TRIPLE" && this.image) {
      const source = this.image.getTripleSliceSource();
      this.canvas3d.setTripleSliceSource(source);
      this.canvas3d.setTripleSliceChangeCallback((positions) =>
        this.tripleSliceCallback?.([positions.x, positions.y, positions.z])
      );
    } else {
      this.canvas3d.setTripleSliceSource(undefined);
      this.canvas3d.setTripleSliceChangeCallback(undefined);
    }

    this.canvas3d.switchViewMode(mode);

    this.canvas3d.redraw();
  }

  // --- Public triple-slice API ---

  // Triple-slice positions are exposed publicly as normalized values along each axis, so that they are
  // independent of the currently loaded multiscale level. Internally they are held as voxel indices.
  // See sliceIndexToPosition for the position convention.

  /**
   * Set a callback that fires when the user moves the triple-slice crosshairs.
   * The callback receives [x, y, z] slice positions, each from 0 to (N - 1) / N for an axis of N slices.
   */
  setTripleSliceCallback(cb: ((positions: [number, number, number]) => void) | null): void {
    this.tripleSliceCallback = cb ?? undefined;
  }

  /**
   * Get the current triple-slice positions as [x, y, z], each from 0 to (N - 1) / N for an axis of N slices.
   */
  getTripleSlicePositions(): [number, number, number] | undefined {
    if (!this.image) {
      return undefined;
    }
    const positions = sliceIndicesToPositions(this.image.tripleSliceIndices, this.image.volume.imageInfo.volumeSize);
    return [positions.x, positions.y, positions.z];
  }

  /**
   * Set the triple-slice position for a given axis.
   * @param axis "x", "y", or "z"
   * @param position Position along the axis: zero-based slice i of N is i / N. Out-of-range values are clamped.
   */
  setTripleSlicePosition(axis: AxisName, position: number): void {
    if (!this.image) {
      return;
    }
    const size = this.image.volume.imageInfo.volumeSize[axis];
    this.image.setTripleSliceIndex(axis, slicePositionToIndex(position, size));
    this.canvas3d.redraw();
  }

  /**
   * Sets the current Z-slice when in the XY view mode.
   * @param volume Volume to slice along the z-axis.
   * @param slice Integer slice index along the z-axis.
   * @deprecated Will be removed in a future major version; replace with
   * `setZSliceIndex`.
   * @returns true if the Z-slice was successfully set, false otherwise.
   */
  setZSlice(volume: Volume, slice: number): boolean {
    if (!this.image?.isZSliceValid(volume, slice) || !this.image) {
      return false;
    }
    this.image.setZSlice(slice);
    this.canvas3d.redraw();
    return true;
  }

  /**
   * Sets the current Z-slice by index when in the XY view mode. Must be in the
   * range [0, N - 1], where N is the number of slices in the Z-axis for the
   * volume (`volume.imageInfo.volumeSize.z`).
   *
   * See {@link setZSlicePosition} to set the Z-slice by relative position
   * instead.
   * @param volume Volume to slice along the z-axis.
   * @param slice Integer slice index along the z-axis.
   * @returns true once the Z-slice was successfully loaded, false otherwise.
   */
  async setZSliceIndex(volume: Volume, slice: number): Promise<boolean> {
    if (!this.image?.isZSliceValid(volume, slice) || !this.image) {
      return false;
    }
    await this.image.setZSlice(slice);
    this.canvas3d.redraw();
    return true;
  }

  /**
   * Sets the current Z-slice by normalized position when in the XY view mode.
   *
   * See {@link setZSliceIndex} to set the Z-slice by index instead.
   * @param volume Volume to slice along the z-axis.
   * @param position Position along the z-axis, in a [0, 1] range. For any
   * 0-based slice `i` of `N` slices, its position is `i / N`. Out-of-range
   * values are clamped.
   * @returns true once the Z-slice was successfully loaded, false otherwise.
   */
  async setZSlicePosition(volume: Volume, position: number): Promise<boolean> {
    if (!this.image) {
      return false;
    }
    const size = this.image.volume.imageInfo.volumeSize.z;
    const slice = slicePositionToIndex(position, size);
    if (!this.image?.isZSliceValid(volume, slice)) {
      return false;
    }
    await this.image.setZSlice(slice);
    this.canvas3d.redraw();
    return true;
  }

  /**
   * Enable or disable 3d axis display at lower left.
   * @param {boolean} showAxis
   */
  setShowAxis(showAxis: boolean): void {
    this.canvas3d.showAxis = showAxis;
    this.canvas3d.redraw();
  }

  /**
   * Enable or disable scale indicators.
   * @param showScaleBar
   */
  setShowScaleBar(showScaleBar: boolean): void {
    this.canvas3d.setShowOrthoScaleBar(showScaleBar);
    this.canvas3d.setShowPerspectiveScaleBar(
      showScaleBar && !!this.image?.showBoundingBox && this.volumeRenderMode !== RenderMode.PATHTRACE
    );
  }

  /**
   * Enable or disable time indicator.
   * @param showTimestepIndicator
   */
  setShowTimestepIndicator(showIndicator: boolean): void {
    const times = this.image?.volume.imageInfo.times;
    const hasTimes = !!times && times > 1;
    this.canvas3d.setShowTimestepIndicator(showIndicator && hasTimes);
  }

  /**
   * Set the position of the axis indicator, as a corner of the viewport and horizontal and vertical margins from the
   * edge of the viewport.
   * @param {number} marginX
   * @param {number} marginY
   * @param {string} [corner] The corner of the viewport in which the axis appears. Default: `"bottom_left"`.
   *  TypeScript users should use the `ViewportCorner` enum. Otherwise, corner is one of: `"top_left"`, `"top_right"`,
   *  `"bottom_left"`, `"bottom_right"`.
   */
  setAxisPosition(marginX: number, marginY: number, corner: ViewportCorner = ViewportCorner.BOTTOM_LEFT): void {
    this.canvas3d.setAxisPosition(marginX, marginY, corner);
    if (this.canvas3d.showAxis) {
      this.canvas3d.redraw();
    }
  }

  /**
   * Set the position of the scale bar, as a corner of the viewport and horizontal and vertical margins from the edge
   * of the viewport.
   * @param {number} marginX
   * @param {number} marginY
   * @param {string} [corner] The corner of the viewport in which the scale bar appears. Default: `"bottom_right"`.
   *  TypeScript users should use the `ViewportCorner` enum. Otherwise, corner is one of: `"top_left"`, `"top_right"`,
   *  `"bottom_left"`, `"bottom_right"`.
   */
  setScaleBarPosition(marginX: number, marginY: number, corner = ViewportCorner.BOTTOM_RIGHT): void {
    this.canvas3d.setIndicatorPosition(false, marginX, marginY, corner);
  }

  /**
   * Set the position of the time step indicator, as a corner of the viewport and horizontal and vertical margins from
   * the edge of the viewport.
   * @param {number} marginX
   * @param {number} marginY
   * @param {string} [corner] The corner of the viewport in which the scale bar appears. Default: `"bottom_right"`.
   *  TypeScript users should use the `ViewportCorner` enum. Otherwise, corner is one of: `"top_left"`, `"top_right"`,
   *  `"bottom_left"`, `"bottom_right"`.
   */
  setTimestepIndicatorPosition(marginX: number, marginY: number, corner = ViewportCorner.BOTTOM_RIGHT): void {
    this.canvas3d.setIndicatorPosition(true, marginX, marginY, corner);
  }

  /**
   * Set the vertical position of the horizontally centered low-resolution indicator.
   * @param {number} marginY
   * @param {boolean} [fromTop] Whether the margin is measured from the top. Default: `false`.
   */
  setLowResIndicatorPosition(marginY: number, fromTop = false): void {
    this.canvas3d.setLowResIndicatorPosition(marginY, fromTop);
  }

  /**
   * Enable or disable a turntable rotation mode. The display will continuously spin about the vertical screen axis.
   * @param {boolean} autorotate
   */
  setAutoRotate(autorotate: boolean): void {
    this.canvas3d.setAutoRotate(autorotate);

    if (autorotate) {
      this.onStartControls();
    } else {
      this.onEndControls();
    }
  }

  /**
   * Set the unit symbol for the scale bar (e.g. µm)
   * @param {string} unit
   */
  setScaleUnit(unit: string): void {
    if (this.image) {
      this.image.volume.setUnitSymbol(unit);
      this.updatePerspectiveScaleBar(this.image.volume);
      if (isOrthographicCamera(this.canvas3d.camera)) {
        this.updateOrthoScaleBar(this.image.volume);
      }
    }
  }

  /**
   * Invert axes of volume. -1 to invert, +1 NOT to invert.
   * @param {Object} volume
   * @param {number} flipX x axis sense
   * @param {number} flipY y axis sense
   * @param {number} flipZ z axis sense
   */
  setFlipVolume(volume: Volume, flipX: -1 | 1, flipY: -1 | 1, flipZ: -1 | 1): void {
    this.image?.setFlipAxes(flipX, flipY, flipZ);
    this.redraw();
  }

  setInterpolationEnabled(volume: Volume, active: boolean): void {
    this.image?.setInterpolationEnabled(active);
    this.redraw();
  }

  /**
   * Notify the view that it has been resized.  This will automatically be connected to the window when the View3d is created.
   * @param {HTMLElement=} comp Ignored.
   * @param {number=} w Width, or parent element's offsetWidth if not specified.
   * @param {number=} h Height, or parent element's offsetHeight if not specified.
   * @param {number=} ow Ignored.
   * @param {number=} oh Ignored.
   * @param {Object=} eOpts Ignored.
   */
  resize(comp: HTMLElement | null, w?: number, h?: number, ow?: number, oh?: number, eOpts?: unknown): void {
    this.canvas3d.resize(comp, w, h, ow, oh, eOpts);
    this.image?.setResolution(this.canvas3d.getWidth(), this.canvas3d.getHeight());
    this.redraw();
  }

  /**
   * Set the volume scattering density
   * @param {Object} volume
   * @param {number} density 0..1 UI slider value
   */
  updateDensity(volume: Volume, density: number): void {
    this.image?.setDensity(density);
    this.redraw();
  }

  /**
   * Set the shading method - applies to pathtraced render mode only
   * @param {Object} volume
   * @param {number} isbrdf 0: brdf, 1: isotropic phase function, 2: mixed
   */
  updateShadingMethod(volume: Volume, isbrdf: boolean): void {
    this.image?.updateShadingMethod(isbrdf);
  }

  /**
   * Set gamma levels: this affects the transparency and brightness of the single pass ray march volume render
   * @param {Object} volume
   * @param {number} gmin
   * @param {number} glevel
   * @param {number} gmax
   */
  setGamma(volume: Volume, gmin: number, glevel: number, gmax: number): void {
    this.image?.setGamma(gmin, glevel, gmax);
    this.redraw();
  }

  /**
   * Set max projection on or off - applies to single pass raymarch render mode only
   * @param {Object} volume
   * @param {boolean} isMaxProject true for max project, false for regular volume ray march integration
   */
  setMaxProjectMode(volume: Volume, isMaxProject: boolean): void {
    this.image?.setMaxProjectMode(isMaxProject);
    this.redraw();
  }

  /**
   * Notify the view that the set of active volume channels has been modified.
   * @param {Object} volume
   */
  updateActiveChannels(_volume: Volume): void {
    this.image?.fuse();
    this.redraw();
  }

  /**
   * Notify the view that transfer function lookup table data has been modified.
   * @param {Object} volume
   */
  updateLuts(_volume: Volume): void {
    this.image?.updateLuts();
    this.redraw();
  }

  /**
   * Notify the view that color and appearance settings have been modified.
   * @param {Object} volume
   */
  updateMaterial(_volume: Volume): void {
    this.image?.updateMaterial();
    this.redraw();
  }

  /**
   * Increase or decrease the overall brightness of the rendered image
   * @param {number} e 0..1
   */
  updateExposure(e: number): void {
    this.exposure = e;
    this.image?.setBrightness(e);
    this.redraw();
  }

  /**
   * Set camera focus properties.
   * @param {number} fov Vertical field of view in degrees
   * @param {number} focalDistance view-space units for center of focus
   * @param {number} apertureSize view-space units for radius of camera aperture
   */
  updateCamera(fov: number, focalDistance: number, apertureSize: number): void {
    this.canvas3d.updateCameraFocus(fov, focalDistance, apertureSize);

    this.image?.onCameraChanged(fov, focalDistance, apertureSize);
    this.redraw();
  }

  /**
   * Set clipping range (between 0 and 1, relative to bounds) for the current volume.
   * @param {Object} volume
   * @param {number} xmin 0..1, should be less than xmax
   * @param {number} xmax 0..1, should be greater than xmin
   * @param {number} ymin 0..1, should be less than ymax
   * @param {number} ymax 0..1, should be greater than ymin
   * @param {number} zmin 0..1, should be less than zmax
   * @param {number} zmax 0..1, should be greater than zmin
   */
  updateClipRegion(
    volume: Volume,
    xmin: number,
    xmax: number,
    ymin: number,
    ymax: number,
    zmin: number,
    zmax: number
  ): void {
    this.image?.updateClipRegion(xmin, xmax, ymin, ymax, zmin, zmax);
    this.redraw();
  }

  /**
   * Set clipping range (between 0 and 1) for a given axis.
   * Calling this allows the rendering to compensate for changes in thickness in orthographic views that affect how bright the volume is.
   * @param {Object} volume
   * @param {string} axis x, y, or z axis
   * @param {number} minval 0..1, should be less than maxval
   * @param {number} maxval 0..1, should be greater than minval
   * @param {boolean} isOrthoAxis is this an orthographic projection or just a clipping of the range for perspective view
   */
  setAxisClip(volume: Volume, axis: AxisName, minval: number, maxval: number, isOrthoAxis: boolean): void {
    this.image?.setAxisClip(axis, minval, maxval, isOrthoAxis);
    this.redraw();
  }

  /**
   * Update lights
   * @param {Array} state array of Lights
   */
  updateLights(state: Light[]): void {
    // TODO flesh this out
    this.lights = state;

    this.image?.updateLights(state);
  }

  /**
   * Set a sampling rate to trade performance for quality.
   * @param {number} value (+epsilon..1) 1 is max quality, ~0.1 for lowest quality and highest speed
   */
  updatePixelSamplingRate(value: number): void {
    if (this.pixelSamplingRate === value) {
      return;
    }
    this.pixelSamplingRate = value;
    this.image?.setPixelSamplingRate(value);
  }

  /**
   * Set the opacity of the mask channel
   * @param {Object} volume
   * @param {number} value (0..1) 0 for full transparent, 1 for fully opaque
   */
  updateMaskAlpha(volume: Volume, value: number): void {
    this.image?.setMaskAlpha(value);
    this.redraw();
  }

  /**
   * Show / hide volume channels
   * @param {Object} volume
   * @param {number} channel
   * @param {boolean} enabled
   */
  setVolumeChannelEnabled(volume: Volume, channel: number, enabled: boolean): void {
    this.image?.setChannelOptions(channel, { enabled });
    this.redraw();
  }

  /**
   * Set the material for a channel
   * @param {Object} volume
   * @param {number} channelIndex
   * @param {Array.<number>} colorrgb [r,g,b]
   * @param {Array.<number>} specularrgb [r,g,b]
   * @param {Array.<number>} emissivergb [r,g,b]
   * @param {number} glossiness
   */
  updateChannelMaterial(
    volume: Volume,
    channelIndex: number,
    colorrgb: [number, number, number],
    specularrgb: [number, number, number],
    emissivergb: [number, number, number],
    glossiness: number
  ): void {
    this.image?.updateChannelMaterial(channelIndex, colorrgb, specularrgb, emissivergb, glossiness);
  }

  /**
   * Set the color for a channel
   * @param {Object} volume
   * @param {number} channelIndex
   * @param {Array.<number>} colorrgb [r,g,b]
   */
  updateChannelColor(volume: Volume, channelIndex: number, colorrgb: [number, number, number]): void {
    this.image?.updateChannelColor(channelIndex, colorrgb);
  }

  /**
   * Switch between single pass ray-marched volume rendering and progressive path traced rendering.
   * This setting is relevant for 3d modes and in particular is used to distinguish path trace
   * from any other rendering algorithm.
   * @param {RenderMode} mode RAYMARCH for single pass ray march, PATHTRACE for progressive path trace
   */
  setVolumeRenderMode(mode: RenderMode.PATHTRACE | RenderMode.RAYMARCH): void {
    if (mode === this.volumeRenderMode) {
      return;
    }

    this.volumeRenderMode = mode;
    if (this.image) {
      const isPathtrace = mode === RenderMode.PATHTRACE;
      this.image.setRenderUpdateListener((iteration) => {
        this.dispatchEvent({ type: "renderIteration", iteration, isPathtrace });
        this.renderUpdateListener?.(iteration);
      });

      const viewMode = this.image.getViewMode();
      if (viewMode === Axis.Z || viewMode === Axis.TRIPLE) {
        // if the camera view is in single-slice view, then we don't want to change
        // anything but still remember the mode for when we switch back to a volumetric view
        return;
      } else if (mode === RenderMode.PATHTRACE && this.canvas3d.hasWebGL2) {
        this.image.setVolumeRendering(RenderMode.PATHTRACE);
        this.image.updateLights(this.lights);
        // pathtrace is a continuous rendering mode
        this.canvas3d.startRenderLoop();
      } else if (mode === RenderMode.RAYMARCH) {
        this.image.setVolumeRendering(RenderMode.RAYMARCH);
        this.canvas3d.redraw();
      }
      this.updatePixelSamplingRate(this.pixelSamplingRate);
      this.image.setIsOrtho(isOrthographicCamera(this.canvas3d.camera));
      this.image.setResolution(this.canvas3d.getWidth(), this.canvas3d.getHeight());
      this.setAutoRotate(this.canvas3d.controls.autoRotate);
    }

    // TODO remove when pathtrace supports a bounding box
    this.canvas3d.setShowPerspectiveScaleBar(
      this.canvas3d.showOrthoScaleBar && !!this.image?.showBoundingBox && mode !== RenderMode.PATHTRACE
    );
  }

  /**
   *
   * @param {Object} volume
   * @param {Array.<number>} xyz
   */
  setVolumeTranslation(volume: Volume, xyz: [number, number, number]): void {
    this.image?.setTranslation(new Vector3().fromArray(xyz));
    this.redraw();
  }

  /**
   *
   * @param {Object} volume
   * @param {Array.<number>} eulerXYZ
   */
  setVolumeRotation(volume: Volume, eulerXYZ: [number, number, number]): void {
    this.image?.setRotation(new Euler().fromArray(eulerXYZ));
    this.redraw();
  }

  setVolumeScale(volume: Volume, xyz: [number, number, number]): void {
    this.image?.setScale(new Vector3().fromArray(xyz));
    this.redraw();
  }

  /**
   * Reset the camera to its default position
   */
  resetCamera(onRegionCenter = true): void {
    const center = onRegionCenter ? this.image?.getModelCenter() : undefined;

    this.canvas3d.resetCamera(center);
    this.image?.onResetCamera();
    this.redraw();
  }

  hasWebGL2(): boolean {
    return this.canvas3d.hasWebGL2;
  }

  handleKeydown = (event: KeyboardEvent): void => {
    // control-option-1 (mac) or ctrl-alt-1 (windows)
    if (event.code === "Digit1" && event.altKey && event.ctrlKey) {
      if (this.tweakpane) {
        const tp = this.tweakpane;
        wrapTweakpaneCall(() => tp.dispose());
        this.tweakpane = null;
      } else {
        this.tweakpane = this.setupGui(this.canvas3d.containerdiv);
      }
    }
  };

  removeEventListeners(): void {
    window.removeEventListener("keydown", this.handleKeydown);
  }

  /**
   * @description Set the selected ID for a given channel. This is used to show
   * an outline around pixels with the selected ID.
   * @param volume the image to set the selected ID on
   * @param channel the channel index where the selected ID is
   * @param id the selected id
   */
  setSelectedID(volume: Volume, channel: number, id: number): void {
    // Note: Channel and volume params do not do anything currently...
    // deprecate/refactor in the future?
    const needRedraw = this.image?.setSelectedID(channel, id);
    if (needRedraw) {
      this.image?.fuse();
      this.redraw();
    }
  }

  /**
   * @description Sets a lookup table mapping from an ID to whether it is
   * selected. Used for outlining multiple selected IDs.
   * @param idLut A Uint8Array where, for an ID `i`, `idLut[i] > 0` if the ID is
   * selected. When the outline palette is enabled (see `setChannelColorizeFeature()`),
   * the color is given by `outlinePalette[idLut[i] - 1]`.
   */
  setSelectedIDs(idLut: Uint8Array): void {
    this.image?.setSelectedIdsLut(idLut);
    if (this.image) {
      this.redraw();
    }
  }

  /**
   * Adds a Line3d object as a child of the Volume, if a volume has been added
   * to the view and the line is not already a child of it. Line positions will
   * be in the normalized coordinate space of the Volume, where the origin
   * (0,0,0) is at the center of the Volume and the extent is from -0.5 to 0.5
   * in each axis.
   * @deprecated Will be removed in the next major release. Use `addDrawableObject` instead.
   */
  addLineObject(line: Line3d): void {
    return this.addDrawableObject(line);
  }

  /**
   * Returns whether a Line3d object exists as a child of the volume.
   * @deprecated Will be removed in the next major release. Use `hasDrawableObject` instead.
   */
  hasLineObject(line: Line3d): boolean {
    return this.hasDrawableObject(line);
  }

  /**
   * Removes a Line3d object from the Volume, if it exists. Note that the
   * object's resources are not freed automatically (e.g. via `line.cleanup()`).
   * @deprecated Will be removed in the next major release. Use `removeDrawableObject` instead.
   */
  removeLineObject(line: Line3d): void {
    return this.removeDrawableObject(line);
  }

  /**
   * Adds a drawable object as a child of the Volume, if it does not already
   * exist. Objects will be in the normalized coordinate space of the Volume,
   * where the origin (0,0,0) is at the center of the Volume and the extent is
   * from -0.5 to 0.5 in each axis.
   */
  addDrawableObject(object: IDrawableObject): void {
    if (this.image) {
      this.image.addDrawableObject(object);
      this.redraw();
    }
  }

  /** Returns whether a drawable object exists as a child of the volume. */
  hasDrawableObject(object: IDrawableObject): boolean {
    return this.image ? this.image.hasDrawableObject(object) : false;
  }

  /**
   * Removes a drawable object from the Volume, if it exists. Note that the
   * object's resources are not freed automatically (e.g. via `object.cleanup()`).
   */
  removeDrawableObject(object: IDrawableObject): void {
    if (this.image) {
      this.image.removeDrawableObject(object);
      this.redraw();
    }
  }

  /**
   * @description Enable or disable picking on a volume.  If enabled, the channelIndex is used to determine which channel to pick.
   * @param volume the image to enable picking on
   * @param enabled set true to enable, false to disable
   * @param channelIndex if enabled is set to true, pass the pickable channel index here
   */
  enablePicking(volume: Volume, enabled: boolean, channelIndex = 0): void {
    if (this.image) {
      this.image.enablePicking(enabled, channelIndex);
    }
  }

  /**
   * @description This function is used to determine if a mouse event occurred over a volume object.
   * @param offsetX mouse event x coordinate
   * @param offsetY mouse event y coordinate
   * @returns id of object that is under offsetX, offsetY. -1 if none
   */
  hitTest(offsetX: number, offsetY: number): number {
    if (!this.image) {
      return -1;
    }
    return this.canvas3d.hitTest(offsetX, offsetY, this.image.getPickBuffer());
  }

  private setupGui(container: HTMLElement): Pane {
    return wrapTweakpaneCall(() => {
      const pane = new Pane({ title: "Advanced Settings", container });
      const paneStyle: Partial<CSSStyleDeclaration> = {
        position: "absolute",
        top: "0",
        right: "0",
      };
      Object.assign(pane.element.style, paneStyle);

      // LIGHTS
      const lights = pane.addFolder({ title: "Lights (isosurface)" });

      const addFolderForLight = (light: ThreeLight, title: string): void => {
        const folder = lights.addFolder({ title, expanded: false });
        folder.addInput(light, "color", { color: { type: "float" } }).on("change", (_event) => this.redraw());
        folder.addInput(light, "intensity", { min: 0 }).on("change", (_event) => this.redraw());
        if (!(light as AmbientLight).isAmbientLight) {
          folder.addInput(light, "position").on("change", (_event) => this.redraw());
        }
      };

      addFolderForLight(this.spotLight, "spot light");
      addFolderForLight(this.ambientLight, "ambient light");
      addFolderForLight(this.reflectedLight, "reflected light");
      addFolderForLight(this.fillLight, "fill light");

      this.image?.setupGui(pane);

      const prefetch = pane.addFolder({ title: "Prefetch" });
      // Not all `VolumeLoader`s implement `updateFetchOptions`. This cast makes it sound to try to call it, but we
      //   still have to be careful to null-check it!
      // TODO depending on how the relationship between loaders and images pans out, it's not impossible that the loader
      //   for an image will be changeable and this variable will capture a stale reference to old loaders. Careful!
      const loader = this.image?.volume.loader as WorkerLoader | undefined;
      // one number will be used for all axis directions
      prefetch.addInput(allGlobalLoadingOptions, "numChunksToPrefetchAhead").on("change", (event) => {
        loader?.updateFetchOptions?.({
          maxPrefetchDistance: [event.value, event.value, event.value, event.value],
        });
        this.image?.volume.updateRequiredData({});
      });
      // should we try to prefetch along Z even if we are only playing along T?
      prefetch.addInput(allGlobalLoadingOptions, "prefetchAlongNonPlayingAxis").on("change", (event) => {
        loader?.updateFetchOptions?.({ onlyPriorityDirections: !event.value });
      });
      // when multiple prefetch frames arrive at once, should we slow down how quickly we load them?
      prefetch.addInput(allGlobalLoadingOptions, "throttleArrivingChannelData").on("change", (event) => {
        loader?.getContext?.().setThrottleChannelData(event.value);
      });

      return pane;
    });
  }
}
