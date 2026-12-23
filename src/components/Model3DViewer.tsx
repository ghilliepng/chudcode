import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import {
  Box,
  Camera,
  Grid,
  Loader2,
  MoveHorizontal,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';

type ShadingMode = 'lit' | 'clay' | 'normals';
type CameraPreset = 'iso' | 'front' | 'back' | 'side' | 'top';

interface ModelStats {
  triangles: number;
  vertices: number;
  meshes: number;
  materials: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

interface Props {
  name: string;
  format: 'glb' | 'gltf' | 'fbx' | 'obj' | 'stl';
  base64: string;
  convertedFromBlend?: boolean;
  onAnnotateSnapshot?: (dataUrl: string, name: string) => void;
  onCompareSnapshot?: (dataUrl: string, name: string) => void;
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function countModelStats(root: THREE.Object3D): ModelStats {
  let triangles = 0;
  let vertices = 0;
  let meshes = 0;
  const mats = new Set<THREE.Material>();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    meshes += 1;
    const geom = mesh.geometry;
    const pos = geom.getAttribute('position');
    if (pos) vertices += pos.count;
    if (geom.index) {
      triangles += Math.round(geom.index.count / 3);
    } else if (pos) {
      triangles += Math.round(pos.count / 3);
    }
    if (Array.isArray(mesh.material)) {
      mesh.material.forEach((m) => mats.add(m));
    } else if (mesh.material) {
      mats.add(mesh.material);
    }
  });

  const box = new THREE.Box3().setFromObject(root);
  const sz = new THREE.Vector3();
  box.getSize(sz);
  return {
    triangles,
    vertices,
    meshes,
    materials: mats.size,
    sizeX: sz.x,
    sizeY: sz.y,
    sizeZ: sz.z,
  };
}

export const Model3DViewer: React.FC<Props> = ({
  name,
  format,
  base64,
  convertedFromBlend,
  onAnnotateSnapshot,
  onCompareSnapshot,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const modelRootRef = useRef<THREE.Object3D | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const origMaterialsRef = useRef<Map<THREE.Mesh, THREE.Material | THREE.Material[]>>(new Map());
  const clayMatRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const normalMatRef = useRef<THREE.MeshNormalMaterial | null>(null);
  const radiusRef = useRef<number>(2.5);
  const centerYRef = useRef<number>(1.0);
  /** Draw one frame (the viewer renders on demand, not every frame). */
  const requestRenderRef = useRef<(() => void) | null>(null);
  const keepRenderingRef = useRef<((ms: number) => void) | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<ModelStats | null>(null);
  const [shading, setShading] = useState<ShadingMode>('lit');
  const [wireframe, setWireframe] = useState(false);
  const [doubleSided, setDoubleSided] = useState(true);
  const [showGrid, setShowGrid] = useState(true);
  const [autoRotate, setAutoRotate] = useState(false);

  const applyCameraPreset = useCallback((preset: CameraPreset) => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    const r = Math.max(1.2, radiusRef.current);
    const cy = centerYRef.current;
    const d = r * 2.35;
    ctrl.target.set(0, cy, 0);
    if (preset === 'front') cam.position.set(0, cy + r * 0.15, d);
    else if (preset === 'back') cam.position.set(0, cy + r * 0.15, -d);
    else if (preset === 'side') cam.position.set(d, cy + r * 0.15, 0);
    else if (preset === 'top') cam.position.set(0, cy + d * 1.15, 0.001);
    else cam.position.set(d * 0.72, cy + r * 0.65, d * 0.72);
    cam.lookAt(ctrl.target);
    ctrl.update();
    requestRenderRef.current?.();
  }, []);

  // Apply shading / wireframe / double-sided toggles live without reloading mesh
  useEffect(() => {
    const root = modelRootRef.current;
    if (!root) return;
    const clayMat = clayMatRef.current;
    const normalMat = normalMatRef.current;
    const side = doubleSided ? THREE.DoubleSide : THREE.FrontSide;

    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (shading === 'clay' && clayMat) {
        clayMat.wireframe = wireframe;
        clayMat.side = side;
        mesh.material = clayMat;
      } else if (shading === 'normals' && normalMat) {
        normalMat.wireframe = wireframe;
        normalMat.side = side;
        mesh.material = normalMat;
      } else {
        const orig = origMaterialsRef.current.get(mesh);
        if (orig) {
          mesh.material = orig;
          const list = Array.isArray(orig) ? orig : [orig];
          for (const m of list) {
            if ('wireframe' in m) (m as THREE.MeshStandardMaterial).wireframe = wireframe;
            m.side = side;
            m.needsUpdate = true;
          }
        }
      }
    });
    // Recompiled materials / textures may take a few frames to show
    keepRenderingRef.current?.(300);
  }, [shading, wireframe, doubleSided]);

  useEffect(() => {
    if (gridRef.current) gridRef.current.visible = showGrid;
    requestRenderRef.current?.();
  }, [showGrid]);

  useEffect(() => {
    if (controlsRef.current) controlsRef.current.autoRotate = autoRotate;
    requestRenderRef.current?.();
  }, [autoRotate]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let cancelled = false;
    setLoading(true);
    setError(null);
    setStats(null);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0c1018');

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.01, 500);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    rendererRef.current = renderer;

    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.rotateSpeed = 0.85;
    controls.zoomSpeed = 1.1;
    controls.panSpeed = 0.85;
    controls.autoRotate = autoRotate;
    controls.autoRotateSpeed = 1.8;
    controlsRef.current = controls;

    // Studio 3-point lighting
    const hemi = new THREE.HemisphereLight('#dbeafe', '#1e293b', 1.15);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#ffffff', 2.0);
    keyLight.position.set(6, 10, 8);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight('#93c5fd', 0.85);
    fillLight.position.set(-7, 4, 4);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight('#f59e0b', 0.75);
    rimLight.position.set(-4, 6, -8);
    scene.add(rimLight);

    const grid = new THREE.GridHelper(14, 28, '#334155', '#1e293b');
    grid.visible = showGrid;
    scene.add(grid);
    gridRef.current = grid;

    const clayMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.65,
      metalness: 0.08,
      side: THREE.DoubleSide,
    });
    const normalMat = new THREE.MeshNormalMaterial({
      flatShading: false,
      side: THREE.DoubleSide,
    });
    clayMatRef.current = clayMat;
    normalMatRef.current = normalMat;

    const mountLoadedObject = (rawObj: THREE.Object3D) => {
      if (cancelled) return;

      // Normalize scale & center cleanly on top of the floor grid
      rawObj.updateMatrixWorld(true);
      const rawStats = countModelStats(rawObj);
      const box = new THREE.Box3().setFromObject(rawObj);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);

      const maxDim = Math.max(size.x, size.y, size.z, 0.0001);
      const targetSpan = 4.2;
      const scale = targetSpan / maxDim;

      const wrapper = new THREE.Group();
      rawObj.scale.multiplyScalar(scale);
      rawObj.position.set(
        -center.x * scale,
        -box.min.y * scale,
        -center.z * scale
      );
      wrapper.add(rawObj);
      scene.add(wrapper);
      modelRootRef.current = wrapper;

      const origMap = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
      const fallbackMat = new THREE.MeshStandardMaterial({
        color: '#94a3b8',
        roughness: 0.55,
        metalness: 0.25,
        side: THREE.DoubleSide,
      });

      wrapper.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        if (mesh.geometry && !mesh.geometry.getAttribute('normal')) {
          mesh.geometry.computeVertexNormals();
        }
        if (!mesh.material) {
          mesh.material = fallbackMat;
        }
        const matList = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of matList) {
          m.side = THREE.DoubleSide;
          // Ensure completely unlit/black FBX Phong materials still look crisp under studio lighting
          const std = m as THREE.MeshStandardMaterial;
          if (std.color && std.color.r === 0 && std.color.g === 0 && std.color.b === 0 && !std.map) {
            std.color.set('#64748b');
          }
          m.needsUpdate = true;
        }
        origMap.set(mesh, mesh.material);
      });
      origMaterialsRef.current = origMap;

      const normBox = new THREE.Box3().setFromObject(wrapper);
      const sphere = new THREE.Sphere();
      normBox.getBoundingSphere(sphere);
      radiusRef.current = Math.max(0.8, sphere.radius);
      centerYRef.current = Math.max(0.2, sphere.center.y);

      setStats(rawStats);
      setLoading(false);
      applyCameraPreset('iso');
      // Keep drawing briefly so textures that decode after parsing still appear
      keepRenderingRef.current?.(3000);
    };

    const parseModel = async () => {
      try {
        const buf = base64ToArrayBuffer(base64);
        if (format === 'glb' || format === 'gltf') {
          const loader = new GLTFLoader();
          const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
            if (format === 'gltf') {
              const text = new TextDecoder().decode(buf);
              loader.parse(text, '', resolve, reject);
            } else {
              loader.parse(buf, '', resolve, reject);
            }
          });
          mountLoadedObject(gltf.scene);
        } else if (format === 'fbx') {
          const loader = new FBXLoader();
          const fbx = loader.parse(buf, '');
          mountLoadedObject(fbx);
        } else if (format === 'obj') {
          const loader = new OBJLoader();
          const text = new TextDecoder().decode(buf);
          const obj = loader.parse(text);
          mountLoadedObject(obj);
        } else if (format === 'stl') {
          const loader = new STLLoader();
          const geom = loader.parse(buf);
          geom.computeVertexNormals();
          const mesh = new THREE.Mesh(
            geom,
            new THREE.MeshStandardMaterial({
              color: '#cbd5e1',
              roughness: 0.45,
              metalness: 0.2,
              side: THREE.DoubleSide,
            })
          );
          mountLoadedObject(mesh);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    };

    // Render on demand: a frame whenever something changes (camera move, toggles, resize, load),
    // looping only while orbit damping / auto-rotate keeps the camera moving.
    let rafId = 0;
    let keepAliveUntil = 0;
    const renderFrame = () => {
      rafId = 0;
      if (cancelled) return;
      const moved = controls.update(); // may emit 'change' and queue the next frame itself
      renderer.render(scene, camera);
      if (moved || controls.autoRotate || performance.now() < keepAliveUntil) requestRender();
    };
    const requestRender = () => {
      if (!rafId && !cancelled) rafId = requestAnimationFrame(renderFrame);
    };
    /** Keep rendering for a while (e.g. textures that finish decoding after the model loads). */
    const keepRendering = (ms: number) => {
      keepAliveUntil = Math.max(keepAliveUntil, performance.now() + ms);
      requestRender();
    };
    requestRenderRef.current = requestRender;
    keepRenderingRef.current = keepRendering;
    controls.addEventListener('change', requestRender);
    keepRendering(1500);

    void parseModel();

    const ro = new ResizeObserver(() => {
      const w = Math.max(1, container.clientWidth);
      const h = Math.max(1, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender();
    });
    ro.observe(container);

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      requestRenderRef.current = null;
      keepRenderingRef.current = null;
      ro.disconnect();
      controls.removeEventListener('change', requestRender);
      controls.dispose();
      clayMat.dispose();
      normalMat.dispose();
      const disposeMaterial = (m: THREE.Material | null | undefined) => {
        if (!m) return;
        // Free GPU textures referenced by the material (maps, normal maps, ...)
        for (const value of Object.values(m as unknown as Record<string, unknown>)) {
          if (value && (value as THREE.Texture).isTexture) (value as THREE.Texture).dispose();
        }
        m.dispose?.();
      };
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry?.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          mats.forEach((m) => disposeMaterial(m));
        }
      });
      // Original (lit) materials may not be on a mesh right now (clay / normals view)
      for (const orig of origMaterialsRef.current.values()) {
        (Array.isArray(orig) ? orig : [orig]).forEach((m) => disposeMaterial(m));
      }
      origMaterialsRef.current = new Map();
      grid.geometry.dispose();
      (Array.isArray(grid.material) ? grid.material : [grid.material]).forEach((m) => m.dispose());
      renderer.dispose();
      // Release the WebGL context now instead of waiting for GC (browsers cap live contexts)
      renderer.forceContextLoss();
      rendererRef.current = null;
      modelRootRef.current = null;
    };
  }, [base64, format, applyCameraPreset]);

  const captureCanvasPng = (): string | null => {
    const renderer = rendererRef.current;
    if (!renderer) return null;
    try {
      return renderer.domElement.toDataURL('image/png');
    } catch {
      return null;
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#0c1018]">
      {/* 3D Controls Bar */}
      <div className="px-3 py-1.5 border-b border-white/[0.08] bg-black/45 flex items-center justify-between gap-2 flex-wrap text-[11.5px] shrink-0">
        {/* Camera Presets */}
        <div className="flex items-center gap-1 flex-wrap">
          {(['iso', 'front', 'side', 'back', 'top'] as const).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => applyCameraPreset(p)}
              className="px-2 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.14] text-slate-300 hover:text-white capitalize transition-colors"
            >
              {p}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setAutoRotate((v) => !v)}
            className={`flex items-center gap-1 px-2 py-0.5 rounded transition-colors ${
              autoRotate
                ? 'bg-brand-500/25 text-brand-200 border border-brand-400/35'
                : 'bg-white/[0.06] text-slate-300 hover:bg-white/[0.14]'
            }`}
            title="Toggle turntable spin"
          >
            <RefreshCw className={`w-3 h-3 ${autoRotate ? 'animate-spin' : ''}`} />
            <span>Spin</span>
          </button>
        </div>

        {/* Shading & Mesh Inspection Toggles */}
        <div className="flex items-center gap-1 flex-wrap">
          {(['lit', 'clay', 'normals'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setShading(mode)}
              className={`px-2 py-0.5 rounded capitalize transition-colors ${
                shading === mode
                  ? 'bg-white/[0.18] text-white font-medium'
                  : 'bg-white/[0.05] text-slate-400 hover:text-white'
              }`}
            >
              {mode}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setWireframe((v) => !v)}
            className={`px-2 py-0.5 rounded transition-colors ${
              wireframe
                ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/35'
                : 'bg-white/[0.05] text-slate-400 hover:text-white'
            }`}
            title="Toggle wireframe topology"
          >
            Wire
          </button>
          <button
            type="button"
            onClick={() => setDoubleSided((v) => !v)}
            className={`px-2 py-0.5 rounded transition-colors ${
              doubleSided
                ? 'bg-white/[0.14] text-slate-200'
                : 'bg-white/[0.05] text-slate-500 hover:text-white'
            }`}
            title="Toggle double-sided faces (turn off to inspect back-face culling)"
          >
            2-Sided
          </button>
          <button
            type="button"
            onClick={() => setShowGrid((v) => !v)}
            className={`p-1 rounded transition-colors ${
              showGrid ? 'bg-white/[0.14] text-slate-200' : 'bg-white/[0.05] text-slate-500 hover:text-white'
            }`}
            title="Toggle floor grid"
          >
            <Grid className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Snapshot → Annotate / Compare */}
        <div className="flex items-center gap-1">
          {onAnnotateSnapshot && (
            <button
              type="button"
              onClick={() => {
                const url = captureCanvasPng();
                if (url) onAnnotateSnapshot(url, `${name}-3d.png`);
              }}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/30 text-rose-100 transition-colors"
              title="Capture current 3D camera angle to annotate and attach to chat"
            >
              <Camera className="w-3 h-3" />
              <span>Snap → Annotate</span>
            </button>
          )}
          {onCompareSnapshot && (
            <button
              type="button"
              onClick={() => {
                const url = captureCanvasPng();
                if (url) onCompareSnapshot(url, `${name} (3D)`);
              }}
              className="p-1 rounded bg-white/[0.07] hover:bg-white/[0.15] text-slate-200 transition-colors"
              title="Send current 3D angle to Before/After Compare"
            >
              <MoveHorizontal className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => applyCameraPreset('iso')}
            className="p-1 rounded bg-white/[0.07] hover:bg-white/[0.15] text-slate-300 hover:text-white"
            title="Reset camera"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Interactive WebGL Canvas */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

        {loading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/60 backdrop-blur-sm text-[13px] text-slate-300">
            <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            <span>Loading {format.toUpperCase()} 3D model...</span>
          </div>
        )}

        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 p-6 text-center">
            <Box className="w-7 h-7 text-rose-400" />
            <div className="text-[13.5px] font-medium text-rose-200">Could not render 3D model</div>
            <div className="text-[12px] font-mono text-slate-400 max-w-md break-words">{error}</div>
          </div>
        )}

        {/* Stats & Controls Hint Overlay */}
        {stats && !loading && !error && (
          <div className="absolute bottom-2.5 left-3 right-3 flex items-center justify-between gap-2 pointer-events-none text-[11px] font-mono">
            <div className="px-2.5 py-1 rounded-md bg-black/65 border border-white/[0.1] text-slate-300 backdrop-blur-sm flex items-center gap-2.5">
              <span>{stats.triangles.toLocaleString()} tris</span>
              <span className="text-slate-500">·</span>
              <span>{stats.vertices.toLocaleString()} verts</span>
              <span className="text-slate-500">·</span>
              <span>
                {stats.meshes} mesh{stats.meshes === 1 ? '' : 'es'}
              </span>
              {convertedFromBlend && (
                <>
                  <span className="text-slate-500">·</span>
                  <span className="text-amber-300">Blender → GLB</span>
                </>
              )}
            </div>
            <div className="px-2.5 py-1 rounded-md bg-black/55 border border-white/[0.08] text-slate-400 backdrop-blur-sm hidden sm:block">
              LMB Orbit · RMB Pan · Wheel Zoom
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
