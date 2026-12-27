import { Component, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { useGLTF, useAnimations } from '@react-three/drei';
import * as THREE from 'three';
import poster from '../assets/mascot/waving-poster.png';

/**
 * Avatar 3D d'Euri.
 * - modele GLB : redressement auto (exports Tripo = Z-up), centrage, hauteur 1.8
 * - modele rigge (avec clips) : UNE SEULLE animation — clip 'idle' en
 *   continu, 'wave' quand le chat est ouvert (aucune animation procedurale
 *   cumulee : les mouvements en plus ont ete supprimes)
 * - modele statique (sans clips) : animation procedurale de repli
 * - prefers-reduced-motion ou WebGL indisponible -> image fixe
 * - fond transparent (canvas alpha) : aucun fond blanc
 */
const MODEL_URL = `${import.meta.env.BASE_URL}models/euri.glb`;
// Noms des clips TELS QU'EXPORTES dans euri.glb (Idle | Wave | Point |
// Thinking | Celebration). L'ancien nom 'CharacterArmature|Idle' venait du
// prec-editeur : avec lui, aucune clip ne se trouve et le modele reste fige
// (seule l'animation procedurale tournait).
const CLIPS = {
  idle: 'Idle',
  wave: 'Wave',
  thinking: 'Thinking',
} as const;

export type MascotClip = keyof typeof CLIPS;

function EuriModel({ clip, reduced }: { clip: MascotClip; reduced: boolean }) {
  const { scene, animations } = useGLTF(MODEL_URL);
  // IMPORTANT : le 2e argument (root) est OBLIGATOIRE — sans lui, les
  // getters de `actions` retournent undefined (actualRef.current = null)
  // et AUCUN clip ne se joue jamais (c'etait le cas avant : seule
  // l'animation procedurale bougeait, d'ou les "mouvements en plus").
  const { actions } = useAnimations(animations, scene);
  const group = useRef<THREE.Group>(null); // pose normalisee (ecrit une fois)
  const anim = useRef<THREE.Group>(null); // animation (identite, ecrit chaque frame)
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

  // Modele SANS clips uniquement : animation procedurale de repli
  // (rebond, squash & stretch, inclinaisons, respiration).
  // Si le modele est rigge (clips Idle/Wave/Thinking trouves), on ne
  // touche A RIEN : seule l'animation du clip tourne — le rebond
  // procedurale cumule avec le clip donnait des "mouvements en plus"
  // (mission du 27/12/2026 : garder une seule animation).
  useFrame(({ clock }) => {
    const a = anim.current;
    if (!a || reduced || rigged) return;
    const t = clock.elapsedTime;
    const excite = clip === 'wave';

    // cadence de rebond : |sin| = un pulse par demi-periode (0 au sol, 1 a l'apogee)
    const speed = excite ? 6 : 2.2;
    const hop = Math.abs(Math.sin(t * speed));

    // squash fort au sol, etirement en vol + micro-respiration
    const squash = Math.pow(1 - hop, 3);
    const breathe = Math.sin(t * 1.7) * 0.015;
    a.scale.set(
      1 + squash * 0.1 - hop * 0.03,
      1 - squash * 0.12 + hop * 0.06 + breathe,
      1 + squash * 0.1 - hop * 0.03,
    );

    // position : hauteur du rebond + leger derive lateral
    a.position.set(
      Math.sin(t * speed * 0.5) * (excite ? 0.03 : 0.01),
      hop * (excite ? 0.11 : 0.04) + Math.sin(t * 0.9) * 0.01,
      0,
    );

    // inclinaisons : roulis, tangage avant/arriere, lacet (wiggle)
    a.rotation.z = Math.sin(t * (excite ? 6 : 1.3)) * (excite ? 0.14 : 0.04);
    a.rotation.x = Math.sin(t * 0.9) * (excite ? 0.07 : 0.03);
    a.rotation.y = Math.sin(t * (excite ? 5 : 0.8)) * (excite ? 0.2 : 0.06);
  });

  return (
    // groupe d'animation : rebond, squash, inclinaisons (identite, sans rotation)
    <group ref={anim}>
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
