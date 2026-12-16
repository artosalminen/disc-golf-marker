// three.js preview of the generated parts, shown face up as the marker is used.
import * as THREE from 'three';
import { OrbitControls } from '../vendor/three/OrbitControls.js';

export class Preview3D {
  constructor(el) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    el.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 1, 2000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(0, -150, 190);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(-60, -80, 160);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xffffff, 0.8);
    rim.position.set(80, 100, 40);
    this.scene.add(rim);
    // rotate 180 deg about Y: face (printed on the bed, mirrored) now faces up and reads correctly
    this.group = new THREE.Group();
    this.group.rotation.y = Math.PI;
    this.scene.add(this.group);
    this.meshes = {};
    new ResizeObserver(() => this.resize()).observe(el);
    const loop = () => { this.controls.update(); this.renderer.render(this.scene, this.camera); this.raf = requestAnimationFrame(loop); };
    loop();
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // face up (rotated: the face is printed on the bed, mirrored) or the cup up, as printed
  showSide(side) { this.group.rotation.y = side === 'cup' ? 0 : Math.PI; }

  setParts(parts, colors, R, side = 'face') {
    this.showSide(side);
    for (const m of Object.values(this.meshes)) { this.group.remove(m); m.geometry.dispose(); m.material.dispose(); }
    this.meshes = {};
    for (const [k, p] of Object.entries(parts)) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(p.verts, 3));
      g.setIndex(new THREE.BufferAttribute(p.tris, 1));
      const mat = new THREE.MeshStandardMaterial({ color: k === 'art' ? colors.art : colors.body, roughness: 0.55, metalness: 0.02, flatShading: true });
      const mesh = new THREE.Mesh(g, mat);
      this.group.add(mesh);
      this.meshes[k] = mesh;
    }
    if (R && R !== this.R) {
      this.R = R;
      const d = R * 3.9;
      this.camera.position.set(0, -d * 0.6, d * 0.78);
      this.controls.target.set(0, 0, -3);
      this.controls.update();
    }
  }

  setColors(colors) {
    if (this.meshes.body) this.meshes.body.material.color.set(colors.body);
    if (this.meshes.art) this.meshes.art.material.color.set(colors.art);
  }
}
