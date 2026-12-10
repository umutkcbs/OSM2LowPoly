import * as THREE from 'three';
import { CarMeshHandle } from './CarMesh';

/**
 * High-detail, drivable Sport Touring Scooter Motorcycle:
 * - Sculpted clearcoat metallic front fairing, step-through floorboard & flowing rear side panels
 * - Steering front fork assembly (turns with steerAngle): chrome telescopic stanchions, mudguard,
 *   handlebars, rubber grips, brake levers, smoked windscreen, rearview mirrors & live LCD digital dash
 * - 13-inch sport wheels with 6-spoke alloy rims, slotted steel brake discs & red calipers
 * - CVT swingarm transmission, twin red coil-over rear shocks, upswept sport exhaust & rear top-case
 * - Working LED dual headlights (with road Spotlight beam), ruby LED brake/tail lights & kickstand
 * - Seated helmeted rider (hidden automatically in 1st-person view and when stepped off with F)
 */
export function createScooterMesh(initialPaint = '#dc2626'): CarMeshHandle {
  const root = new THREE.Group();
  root.name = 'SportTouringScooter_HighDetail';

  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  const disposableGeos: THREE.BufferGeometry[] = [];
  const disposableMats: THREE.Material[] = [];
  const disposableTex: THREE.Texture[] = [];

  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    disposableGeos.push(g);
    return g;
  };
  const trackMat = <T extends THREE.Material>(m: T): T => {
    disposableMats.push(m);
    return m;
  };
  const trackTex = <T extends THREE.Texture>(t: T): T => {
    disposableTex.push(t);
    return t;
  };

  // =========================================================================
  // MATERIALS
  // =========================================================================
  const paintMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: initialPaint,
      metalness: 0.45,
      roughness: 0.22,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
      envMapIntensity: 1.45,
    })
  );
  const darkTrimMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#1b1f26', roughness: 0.62, metalness: 0.14 })
  );
  const rubberMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#14161a', roughness: 0.92, metalness: 0.04 })
  );
  const chromeMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#e6edf5', metalness: 0.95, roughness: 0.10, envMapIntensity: 1.7 })
  );
  const alloyMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#cfd8e3', metalness: 0.86, roughness: 0.22 })
  );
  const cvtMetalMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#4b5563', metalness: 0.72, roughness: 0.36 })
  );
  const leatherMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#1d2026', roughness: 0.78, metalness: 0.05 })
  );
  const caliperRedMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#dc2626', roughness: 0.32, metalness: 0.45 })
  );
  const mirrorGlassMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#b8c7d9', metalness: 0.98, roughness: 0.03, envMapIntensity: 2.0 })
  );
  const windscreenMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#172330',
      roughness: 0.04,
      metalness: 0.08,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.38,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
  );
  const headlightMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#f8fafc',
      emissive: '#e0f2fe',
      emissiveIntensity: 0.35,
      roughness: 0.12,
      metalness: 0.2,
    })
  );
  const drlMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#bae6fd',
      emissiveIntensity: 0.95,
      roughness: 0.15,
    })
  );
  const taillightMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#ef4444',
      emissiveIntensity: 0.35,
      roughness: 0.2,
    })
  );
  const amberMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      emissive: '#d97706',
      emissiveIntensity: 0.15,
      roughness: 0.25,
    })
  );

  // Soft ground contact shadow under scooter
  const aoTex = trackTex(createContactShadowTexture());
  const aoMat = trackMat(
    new THREE.MeshBasicMaterial({
      map: aoTex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
    })
  );
  const aoPlane = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(1.15, 2.35)), aoMat);
  aoPlane.rotation.x = -Math.PI * 0.5;
  aoPlane.position.y = 0.02;
  root.add(aoPlane);

  // =========================================================================
  // 1. SCULPTED MAIN CHASSIS & BODYWORK
  // =========================================================================
  // Front leg-shield cowl (extruded profile along X with bevels!)
  const frontShieldShape = new THREE.Shape();
  frontShieldShape.moveTo(0.32, 0.32);
  frontShieldShape.lineTo(0.68, 0.38);
  frontShieldShape.lineTo(0.84, 0.74);
  frontShieldShape.lineTo(0.76, 1.04);
  frontShieldShape.lineTo(0.56, 1.08);
  frontShieldShape.lineTo(0.40, 0.66);
  frontShieldShape.closePath();
  const frontShieldGeo = trackGeo(
    new THREE.ExtrudeGeometry(frontShieldShape, {
      depth: 0.44,
      bevelEnabled: true,
      bevelThickness: 0.055,
      bevelSize: 0.045,
      bevelSegments: 2,
    })
  );
  frontShieldGeo.translate(0, 0, -0.22);
  frontShieldGeo.rotateY(-Math.PI * 0.5);
  const frontShield = new THREE.Mesh(frontShieldGeo, paintMat);
  frontShield.castShadow = true;
  frontShield.receiveShadow = true;
  bodyGroup.add(frontShield);

  // Dark matte front center grille / air intake accent on nose
  const frontGrille = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.24, 0.26, 0.06)), darkTrimMat);
  frontGrille.position.set(0, 0.66, 0.855);
  frontGrille.rotation.x = -0.34;
  bodyGroup.add(frontGrille);

  // Inner leg-shield knee panel (dark textured matte plastic facing the rider)
  const innerKneePanel = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.46, 0.56, 0.14)), darkTrimMat);
  innerKneePanel.position.set(0, 0.68, 0.42);
  innerKneePanel.rotation.x = -0.28;
  bodyGroup.add(innerKneePanel);

  // Step-through floorboard deck & center spine tunnel
  const floorDeck = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.52, 0.11, 0.74)), darkTrimMat);
  floorDeck.position.set(0, 0.28, 0.08);
  floorDeck.castShadow = true;
  floorDeck.receiveShadow = true;
  bodyGroup.add(floorDeck);

  const centerTunnel = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.18, 0.18, 0.64)), paintMat);
  centerTunnel.position.set(0, 0.38, 0.08);
  centerTunnel.castShadow = true;
  bodyGroup.add(centerTunnel);

  // Lower belly skid pan
  const bellyPan = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.42, 0.08, 0.96)), darkTrimMat);
  bellyPan.position.set(0, 0.21, 0.04);
  bodyGroup.add(bellyPan);

  // Flowing sculpted rear body side fairings (beveled ExtrudeGeometry)
  const rearBodyShape = new THREE.Shape();
  rearBodyShape.moveTo(-0.92, 0.56);
  rearBodyShape.lineTo(-0.98, 0.74);
  rearBodyShape.lineTo(-0.74, 0.86);
  rearBodyShape.lineTo(0.06, 0.76);
  rearBodyShape.lineTo(0.14, 0.42);
  rearBodyShape.lineTo(-0.22, 0.34);
  rearBodyShape.lineTo(-0.74, 0.46);
  rearBodyShape.closePath();
  const rearBodyGeo = trackGeo(
    new THREE.ExtrudeGeometry(rearBodyShape, {
      depth: 0.42,
      bevelEnabled: true,
      bevelThickness: 0.055,
      bevelSize: 0.04,
      bevelSegments: 2,
    })
  );
  rearBodyGeo.translate(0, 0, -0.21);
  rearBodyGeo.rotateY(-Math.PI * 0.5);
  const rearBody = new THREE.Mesh(rearBodyGeo, paintMat);
  rearBody.castShadow = true;
  rearBody.receiveShadow = true;
  bodyGroup.add(rearBody);

  // Brushed silver side trim spears along rear panels
  for (const side of [-1, 1]) {
    const trimSpear = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.03, 0.05, 0.72)), alloyMat);
    trimSpear.position.set(side * 0.265, 0.64, -0.44);
    trimSpear.rotation.x = 0.14;
    bodyGroup.add(trimSpear);
  }

  // Ergonomic stepped two-tone contoured leather seat
  const seatMain = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.38, 0.14, 0.52)), leatherMat);
  seatMain.position.set(0, 0.81, -0.18);
  seatMain.castShadow = true;
  bodyGroup.add(seatMain);

  const seatPillion = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.36, 0.15, 0.42)), leatherMat);
  seatPillion.position.set(0, 0.88, -0.60);
  seatPillion.rotation.x = 0.06;
  seatPillion.castShadow = true;
  bodyGroup.add(seatPillion);

  // Brushed aluminum passenger grab-rail + sleek color-matched rear top-case luggage box
  const rackBase = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.36, 0.04, 0.34)), alloyMat);
  rackBase.position.set(0, 0.89, -0.94);
  bodyGroup.add(rackBase);

  const topCaseLower = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.42, 0.18, 0.38)), darkTrimMat);
  topCaseLower.position.set(0, 1.00, -0.96);
  topCaseLower.castShadow = true;
  bodyGroup.add(topCaseLower);

  const topCaseLid = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.43, 0.11, 0.39)), paintMat);
  topCaseLid.position.set(0, 1.13, -0.96);
  topCaseLid.castShadow = true;
  bodyGroup.add(topCaseLid);

  const topCaseReflector = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.30, 0.055, 0.03)), taillightMat);
  topCaseReflector.position.set(0, 1.08, -1.16);
  bodyGroup.add(topCaseReflector);

  // =========================================================================
  // 2. DRIVETRAIN, TWIN REAR SHOCKS, EXHAUST & KICKSTAND
  // =========================================================================
  // CVT transmission housing on left side of rear wheel
  const cvtCase = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.11, 0.22, 0.62)), cvtMetalMat);
  cvtCase.position.set(0.17, 0.34, -0.44);
  bodyGroup.add(cvtCase);

  // Twin rear coil-over shock absorbers with sporty red springs
  for (const side of [-1, 1]) {
    const shockRod = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.016, 0.016, 0.34, 8)), chromeMat);
    shockRod.position.set(side * 0.16, 0.48, -0.62);
    shockRod.rotation.x = 0.28;
    bodyGroup.add(shockRod);

    const spring = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.034, 0.034, 0.20, 10)), caliperRedMat);
    spring.position.set(side * 0.16, 0.50, -0.61);
    spring.rotation.x = 0.28;
    bodyGroup.add(spring);
  }

  // Upswept sport exhaust muffler with silver heat shield on right side (-X)
  const mufflerBody = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.068, 0.058, 0.62, 12)), darkTrimMat);
  mufflerBody.rotation.x = Math.PI * 0.5 - 0.16;
  mufflerBody.position.set(-0.23, 0.36, -0.58);
  mufflerBody.castShadow = true;
  bodyGroup.add(mufflerBody);

  const mufflerTip = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.048, 0.055, 0.10, 10)), chromeMat);
  mufflerTip.rotation.x = Math.PI * 0.5 - 0.16;
  mufflerTip.position.set(-0.23, 0.41, -0.90);
  bodyGroup.add(mufflerTip);

  const heatShield = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.03, 0.08, 0.40)), alloyMat);
  heatShield.position.set(-0.295, 0.36, -0.58);
  heatShield.rotation.x = -0.16;
  bodyGroup.add(heatShield);

  // Rear mudguard + license plate bracket
  const rearFender = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.18, 0.26, 0.05)), darkTrimMat);
  rearFender.position.set(0, 0.44, -0.98);
  rearFender.rotation.x = 0.35;
  bodyGroup.add(rearFender);

  const plateMesh = new THREE.Mesh(
    trackGeo(new THREE.BoxGeometry(0.20, 0.14, 0.02)),
    trackMat(new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.4 }))
  );
  plateMesh.position.set(0, 0.45, -1.015);
  plateMesh.rotation.x = 0.35;
  bodyGroup.add(plateMesh);

  // Side kickstand (deploys downward when parked without rider!)
  const kickstandPivot = new THREE.Group();
  kickstandPivot.position.set(0.20, 0.24, -0.12);
  const standLeg = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.015, 0.015, 0.34, 8)), darkTrimMat);
  standLeg.position.set(0.06, -0.14, -0.02);
  standLeg.rotation.z = 0.42;
  kickstandPivot.add(standLeg);
  kickstandPivot.visible = false;
  bodyGroup.add(kickstandPivot);

  // =========================================================================
  // 3. LIGHTING (DUAL LED HEADLIGHT, DRL BROW, RUBY TAILLIGHT, SPOTLIGHT BEAM)
  // =========================================================================
  for (const side of [-1, 1]) {
    const hl = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.14, 0.11, 0.08)), headlightMat);
    hl.position.set(side * 0.13, 0.80, 0.83);
    hl.rotation.x = -0.22;
    bodyGroup.add(hl);

    const drl = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.16, 0.026, 0.06)), drlMat);
    drl.position.set(side * 0.14, 0.87, 0.82);
    drl.rotation.z = side * 0.18;
    bodyGroup.add(drl);

    const turnR = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.07, 0.06, 0.04)), amberMat);
    turnR.position.set(side * 0.16, 0.72, -0.97);
    bodyGroup.add(turnR);
  }
  const tailCluster = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.24, 0.11, 0.06)), taillightMat);
  tailCluster.position.set(0, 0.74, -0.985);
  bodyGroup.add(tailCluster);

  // Forward LED headlight Spotlight beam cone
  const headlightSpot = new THREE.SpotLight('#fff6e5', 0, 52, Math.PI * 0.22, 0.45, 1.4);
  headlightSpot.position.set(0, 0.84, 0.86);
  const spotTarget = new THREE.Object3D();
  spotTarget.position.set(0, 0.15, 18);
  bodyGroup.add(headlightSpot, spotTarget);
  headlightSpot.target = spotTarget;

  // =========================================================================
  // 4. STEERING FRONT FORK, HANDLEBARS, WINDSCREEN, MIRRORS & LIVE LCD DASH!
  // =========================================================================
  const steerPivot = new THREE.Group();
  steerPivot.position.set(0, 0.88, 0.56);
  bodyGroup.add(steerPivot);

  // Twin chrome telescopic front fork tubes sloping forward to the front axle
  for (const side of [-1, 1]) {
    const forkTube = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.024, 0.022, 0.68, 10)), chromeMat);
    forkTube.position.set(side * 0.115, -0.28, 0.09);
    forkTube.rotation.x = -0.28;
    steerPivot.add(forkTube);

    const lowerSlider = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.032, 0.028, 0.30, 10)), darkTrimMat);
    lowerSlider.position.set(side * 0.115, -0.46, 0.14);
    lowerSlider.rotation.x = -0.28;
    steerPivot.add(lowerSlider);
  }

  // Painted front mudguard fender (turns with the front wheel!)
  const frontFenderGeo = trackGeo(new THREE.CylinderGeometry(0.305, 0.305, 0.15, 14, 1, true, -0.75, 1.55));
  frontFenderGeo.rotateZ(Math.PI * 0.5);
  const frontFender = new THREE.Mesh(frontFenderGeo, paintMat);
  frontFender.position.set(0, -0.61, 0.18);
  frontFender.castShadow = true;
  steerPivot.add(frontFender);

  // Handlebar center pod & cowling
  const barPod = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.34, 0.13, 0.24)), darkTrimMat);
  barPod.position.set(0, 0.16, -0.02);
  barPod.castShadow = true;
  steerPivot.add(barPod);

  const barPodCap = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.32, 0.06, 0.20)), paintMat);
  barPodCap.position.set(0, 0.22, 0.01);
  steerPivot.add(barPodCap);

  // Live glowing digital LCD speedometer / tachometer dashboard facing the rider (-Z)
  const dashCanvas = document.createElement('canvas');
  dashCanvas.width = 256;
  dashCanvas.height = 128;
  const dashCtx = dashCanvas.getContext('2d')!;
  const dashTex = trackTex(new THREE.CanvasTexture(dashCanvas));
  dashTex.colorSpace = THREE.SRGBColorSpace;
  const dashMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: dashTex,
      emissiveMap: dashTex,
      emissive: new THREE.Color('#ffffff'),
      emissiveIntensity: 0.72,
      roughness: 0.2,
    })
  );
  const dashScreen = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(0.22, 0.10)), dashMat);
  dashScreen.position.set(0, 0.19, -0.145);
  dashScreen.rotation.y = Math.PI;
  dashScreen.rotation.x = 0.55;
  steerPivot.add(dashScreen);

  let lastDashSpeed = -1;
  const redrawDash = (speedKmh: number, rpm: number) => {
    if (speedKmh === lastDashSpeed) return;
    lastDashSpeed = speedKmh;
    dashCtx.fillStyle = '#071324';
    dashCtx.fillRect(0, 0, 256, 128);
    dashCtx.strokeStyle = '#38bdf8';
    dashCtx.lineWidth = 4;
    dashCtx.strokeRect(4, 4, 248, 120);

    // RPM bar across top
    const rpmFrac = Math.max(0, Math.min(1, (rpm - 1500) / 7000)); // CVT: 1500 idle .. 8500 max
    const bars = 16;
    for (let b = 0; b < bars; b++) {
      const lit = b / bars < rpmFrac;
      dashCtx.fillStyle = !lit ? '#1e293b' : b > 12 ? '#ef4444' : b > 9 ? '#f59e0b' : '#38bdf8';
      dashCtx.fillRect(16 + b * 14, 14, 10, 16);
    }

    // Large crisp digital speed readout
    dashCtx.fillStyle = '#f8fafc';
    dashCtx.font = 'bold 58px monospace';
    dashCtx.textAlign = 'center';
    dashCtx.textBaseline = 'middle';
    dashCtx.fillText(String(speedKmh).padStart(2, '0'), 118, 76);

    dashCtx.fillStyle = '#7dd3fc';
    dashCtx.font = 'bold 18px sans-serif';
    dashCtx.fillText('KM/H', 202, 86);
    dashTex.needsUpdate = true;
  };
  redrawDash(0, 900);

  // Smoked aerodynamic touring windscreen above the headlight pod
  const screenMesh = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.36, 0.34, 0.018)), windscreenMat);
  screenMesh.position.set(0, 0.34, 0.10);
  screenMesh.rotation.x = -0.44;
  steerPivot.add(screenMesh);

  // Handlebars, rubber grips, brake levers & twin chrome rearview mirrors!
  const handleTube = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.016, 0.016, 0.72, 10)), chromeMat);
  handleTube.rotation.z = Math.PI * 0.5;
  handleTube.position.set(0, 0.16, -0.04);
  steerPivot.add(handleTube);

  for (const side of [-1, 1]) {
    const grip = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.15, 10)), rubberMat);
    grip.rotation.z = Math.PI * 0.5;
    grip.position.set(side * 0.32, 0.16, -0.04);
    steerPivot.add(grip);

    const lever = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.13, 0.018, 0.025)), alloyMat);
    lever.position.set(side * 0.28, 0.15, 0.03);
    lever.rotation.y = side * -0.18;
    steerPivot.add(lever);

    // Chrome mirror stalk + mirror housing + reflective glass facing rider
    const stalk = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.008, 0.009, 0.22, 8)), chromeMat);
    stalk.position.set(side * 0.26, 0.28, -0.02);
    stalk.rotation.z = side * -0.35;
    steerPivot.add(stalk);

    const mHouse = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.14, 0.085, 0.032)), darkTrimMat);
    mHouse.position.set(side * 0.34, 0.37, -0.02);
    mHouse.rotation.y = side * -0.22;
    steerPivot.add(mHouse);

    const mGlass = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(0.125, 0.072)), mirrorGlassMat);
    mGlass.position.set(side * 0.34, 0.37, -0.038);
    mGlass.rotation.y = Math.PI + side * -0.22;
    steerPivot.add(mGlass);
  }

  // =========================================================================
  // 5. DETAILED 13-INCH SPORT SCOOTER WHEELS (6-SPOKE ALLOY + BRAKE DISCS)
  // =========================================================================
  const makeScooterWheel = (): THREE.Group => {
    const wg = new THREE.Group();
    const wheelR = 0.27;
    const tireW = 0.135;

    // Rounded thick sport tire
    const tireCore = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(wheelR, wheelR, tireW, 20)), rubberMat);
    tireCore.rotation.z = Math.PI * 0.5;
    tireCore.castShadow = true;
    wg.add(tireCore);

    // Alloy outer rim lip + center hub + 6 spokes
    const rimBarrel = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.175, 0.175, tireW + 0.008, 16)), alloyMat);
    rimBarrel.rotation.z = Math.PI * 0.5;
    wg.add(rimBarrel);

    const innerCut = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.145, 0.145, tireW + 0.012, 16)), darkTrimMat);
    innerCut.rotation.z = Math.PI * 0.5;
    wg.add(innerCut);

    for (let s = 0; s < 3; s++) {
      const spoke = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(tireW + 0.016, 0.31, 0.032)), alloyMat);
      spoke.rotation.x = (s / 3) * Math.PI;
      wg.add(spoke);
    }

    const hub = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.052, 0.052, tireW + 0.024, 12)), chromeMat);
    hub.rotation.z = Math.PI * 0.5;
    wg.add(hub);

    // Slotted steel brake disc rotor + red caliper
    const disc = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.13, 0.13, 0.014, 16)), chromeMat);
    disc.rotation.z = Math.PI * 0.5;
    disc.position.x = 0.085;
    wg.add(disc);

    return wg;
  };

  // Front wheel attached inside steerPivot so it turns with the handlebars!
  const frontWheel = makeScooterWheel();
  frontWheel.position.set(0, -0.61, 0.18); // world local: y = 0.88 - 0.61 = 0.27, z = 0.56 + 0.18 = +0.74
  steerPivot.add(frontWheel);

  const frontCaliper = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.05, 0.08, 0.06)), caliperRedMat);
  frontCaliper.position.set(0.085, -0.56, 0.08);
  steerPivot.add(frontCaliper);

  // Rear wheel mounted to bodyGroup
  const rearWheel = makeScooterWheel();
  rearWheel.position.set(0, 0.27, -0.68);
  bodyGroup.add(rearWheel);

  // =========================================================================
  // 6. SEATED HELMETED RIDER (SHOWN IN 3P RIDING, HIDDEN IN 1P & ON FOOT!)
  // =========================================================================
  const riderGroup = new THREE.Group();
  riderGroup.name = 'ScooterRider';
  bodyGroup.add(riderGroup);

  const jacketMat = trackMat(new THREE.MeshStandardMaterial({ color: '#1e3a5f', roughness: 0.78 }));
  const pantsMat = trackMat(new THREE.MeshStandardMaterial({ color: '#272c35', roughness: 0.85 }));
  const helmetMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#f8fafc',
      roughness: 0.16,
      metalness: 0.15,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
    })
  );
  const visorMat = trackMat(
    new THREE.MeshPhysicalMaterial({ color: '#0b111a', roughness: 0.06, metalness: 0.85, clearcoat: 1.0 })
  );

  // Seated torso leaning slightly forward toward handlebars
  const rTorso = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.40, 0.54, 0.24)), jacketMat);
  rTorso.position.set(0, 1.15, -0.16);
  rTorso.rotation.x = 0.16;
  rTorso.castShadow = true;
  riderGroup.add(rTorso);

  // Full-face glossy motorcycle helmet + dark tinted visor
  const helmet = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.16, 16, 14)), helmetMat);
  helmet.position.set(0, 1.56, -0.10);
  helmet.scale.set(0.94, 1.0, 1.08);
  helmet.castShadow = true;
  riderGroup.add(helmet);

  const visor = new THREE.Mesh(
    trackGeo(new THREE.SphereGeometry(0.164, 14, 10, Math.PI * 0.16, Math.PI * 0.68, Math.PI * 0.28, Math.PI * 0.36)),
    visorMat
  );
  visor.position.set(0, 1.56, -0.095);
  visor.scale.set(0.95, 1.0, 1.09);
  riderGroup.add(visor);

  // Rider arms reaching forward to hold handlebars + legs resting on step-through floorboards
  for (const side of [-1, 1]) {
    const arm = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.055, 0.048, 0.56, 8)), jacketMat);
    arm.position.set(side * 0.27, 1.18, 0.18);
    arm.rotation.x = 1.18;
    arm.rotation.z = side * -0.16;
    arm.castShadow = true;
    riderGroup.add(arm);

    const glove = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.052, 8, 8)), leatherMat);
    glove.position.set(side * 0.31, 1.04, 0.48);
    riderGroup.add(glove);

    const thigh = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.08, 0.068, 0.42, 8)), pantsMat);
    thigh.position.set(side * 0.17, 0.82, 0.04);
    thigh.rotation.x = 1.25;
    thigh.castShadow = true;
    riderGroup.add(thigh);

    const shin = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.065, 0.055, 0.46, 8)), pantsMat);
    shin.position.set(side * 0.19, 0.54, 0.20);
    shin.rotation.x = -0.12;
    shin.castShadow = true;
    riderGroup.add(shin);

    const boot = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.11, 0.09, 0.24)), leatherMat);
    boot.position.set(side * 0.19, 0.36, 0.25);
    riderGroup.add(boot);
  }

  let riderDuck = 0;
  let riderWantedVisible = true;
  let firstPersonActive = false;
  const syncRiderVis = () => {
    riderGroup.visible = riderWantedVisible && !firstPersonActive;
    kickstandPivot.visible = !riderWantedVisible;
  };
  syncRiderVis();

  const wheelMeshes = [frontWheel, rearWheel];
  const frontWheelSteerPivots = [steerPivot];

  return {
    root,
    bodyGroup,
    wheelMeshes,
    frontWheelSteerPivots,
    setPaintColor(hex: string) {
      paintMat.color.set(hex);
    },
    setLights(headlightsOn: boolean, braking: boolean, _reversing: boolean, nightFactor: number) {
      headlightMat.emissiveIntensity = headlightsOn ? 2.6 : 0.35;
      drlMat.emissiveIntensity = headlightsOn ? 1.8 : 0.9;
      headlightSpot.intensity = headlightsOn ? (nightFactor > 0.2 ? 32 : 10) : 0;
      taillightMat.emissiveIntensity = braking ? 3.2 : headlightsOn ? 1.15 : 0.32;
      amberMat.emissiveIntensity = headlightsOn ? 0.4 : 0.12;
    },
    setFirstPersonMode(enabled: boolean) {
      firstPersonActive = enabled;
      syncRiderVis();
    },
    setRiderVisible(visible: boolean) {
      riderWantedVisible = visible;
      syncRiderVis();
    },
    setRiderPose(duck: number) {
      // Ease toward the target pose; lean the whole rider forward about the seat
      riderDuck += (duck - riderDuck) * 0.18;
      const ang = riderDuck * 0.5;
      const sy = 0.92;
      const sz = -0.22;
      // rotate about seat point (0, sy, sz): p' = seat + R(p - seat)
      riderGroup.rotation.x = ang;
      riderGroup.position.set(0, sy - (sy * Math.cos(ang) - sz * Math.sin(ang)) - riderDuck * 0.05, sz - (sy * Math.sin(ang) + sz * Math.cos(ang)));
    },
    updateMotion(spinDelta: number, steerAngle: number, speedKmh: number, rpm: number) {
      // Scale spin for smaller 0.27m scooter wheels vs 0.32m car wheels
      const scooterSpin = spinDelta * (0.32 / 0.27);
      frontWheel.rotation.x += scooterSpin;
      rearWheel.rotation.x += scooterSpin;
      // Rotate handlebars, fork, front wheel, mirrors & windscreen cleanly with steering!
      steerPivot.rotation.y = steerAngle * 0.85;
      redrawDash(speedKmh, rpm);
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(64, 128, 10, 64, 128, 62);
  grad.addColorStop(0, 'rgba(0,0,0,0.85)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.45)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 256);
  const tex = new THREE.CanvasTexture(c);
  return tex;
}
