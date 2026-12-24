import { Component, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { useGLTF, useAnimations } from '@react-three/drei';
import * as THREE from 'three';
import poster from '../assets/mascot/waving-poster.png';

/**
 * Avatar 3D d'Euri.
 * - modele GLB : redressement auto (exports Tripo = Z-up), centrage, hauteur 1.8
 * - modele rigge (avec clips) : 'idle' en continu, 'wave' quand le chat est ouvert
 * - modele statique : animation procedurale (respiration + rebond excite au chat)
 * - prefers-reduced-motion ou WebGL indisponible -> image fixe
 * - fond transparent (canvas alpha) : aucun fond blanc
 */
const MODEL_URL = `${import.meta.env.BASE_URL}models/euri.glb`;
const CLIPS = {
  idle: 'CharacterArmature|Idle',
  wave: 'CharacterArmature|Wave',
} as const;

export type MascotClip = keyof typeof CLIPS;

function EuriModel({ clip, reduced }: { clip: MascotClip; reduced: boolean }) {
  const { scene, animations } = useGLTF(MODEL_URL);
  const { actions } = useAnimations(animations);
  const group = useRef<THREE.Group>(null);
  const spin = useRef<THREE.Group>(null);
  const baseY = useRef(0);
  const rigged = animations.length > 0;

  // Normalisation une fois : Z-up -> Y-up si besoin, centre, pieds a y=-0.9
  useLayoutEffect(() => {
    const g = group.current;
    if (!g) return;
    // remise a zero : l'effet peut tourner deux fois (StrictMode) -> idempotent
    g.rotation.set(0, 0, 0);
    g.scale.setScalar(1);
    g.position.set(0, 0, 0);
    const box = new THREE.Box3().setFromObject(g);
    const size = box.getSize(new THREE.Vector3());
    if (size.z > size.y) g.rotation.x = -Math.PI / 2; // export Tripo pose dekha
    const box2 = new THREE.Box3().setFromObject(g);
    const c = box2.getCenter(new THREE.Vector3());
    const s = box2.getSize(new THREE.Vector3());
    const k = 1.8 / Math.max(s.y, 0.0001); // hauteur cible
    g.scale.setScalar(k);
    g.position.set(-c.x * k, -box2.min.y * k - 0.9, -c.z * k);
    baseY.current = g.position.y;
  }, [scene]);

  // Modele rigge : une seule clip a la fois (effet limite au changement de clip)
  useEffect(() => {
    if (!rigged) return;
    for (const key of Object.keys(actions)) actions[key]?.stop();
    const action = actions[CLIPS[clip]];
    if (!action) return;
    action.reset().play();
    action.paused = reduced;
    if (reduced) action.time = clip === 'wave' ? 0.7 : 1.2;
  }, [clip, reduced, rigged, actions]);

  // Modele statique : tourne en turntable (comme la showcase Tripo) + respiration ;
  // chat ouvert = il s'anime plus vite
  useFrame(({ clock }, delta) => {
    const g = group.current;
    if (!g || rigged || reduced) return;
    const t = clock.elapsedTime;
    const excite = clip === 'wave';
    const speed = excite ? 4.5 : 2;
    const amp = excite ? 0.06 : 0.025;
    if (spin.current) spin.current.rotation.y += delta * (excite ? 1.5 : 0.55); // turntable
    g.position.y = baseY.current + Math.abs(Math.sin(t * speed)) * amp;
    g.rotation.z = Math.sin(t * speed) * 0.03;
  });

  return (
    // groupe exterieur : tourne en turntable autour de l'axe vertical du monde
    <group ref={spin}>
      {/* groupe interieur : pose normalisee (redressement, echelle, centrage) */}
      <group ref={group}>
        <primitive object={scene} />
      </group>
    </group>
  );
}

// Repli si le GLB ne charge pas (404, corruption...) : image fixe.
class ModelFallback extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) return <Still />;
    return this.props.children;
  }
}

function Still() {
  return (
    <img
      src={poster}
      alt=""
      draggable={false}
      className="w-full h-full object-cover select-none"
    />
  );
}

function hasWebGL(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch {
    return false;
  }
}

export default function Mascot3D({
  clip = 'idle',
  reduced = false,
}: {
  clip?: MascotClip;
  reduced?: boolean;
}) {
  const [webgl] = useState(hasWebGL);
  if (reduced || !webgl) return <Still />;

  return (
    <ModelFallback>
      <Canvas
        dpr={[1, 2]}
        gl={{ alpha: true, antialias: true }}
        camera={{ fov: 30, position: [0, 0.05, 3.4] }}
        style={{ width: '100%', height: '100%', display: 'block' }}
      >
        <ambientLight intensity={1} />
        <directionalLight position={[3, 5, 4]} intensity={1.6} />
        <directionalLight position={[-4, 2, -3]} intensity={0.6} />
        <Suspense fallback={null}>
          <EuriModel clip={clip} reduced={reduced} />
        </Suspense>
      </Canvas>
    </ModelFallback>
  );
}

// Prechargement du modele (une seule requete pour tout le site)
useGLTF.preload?.(MODEL_URL);
