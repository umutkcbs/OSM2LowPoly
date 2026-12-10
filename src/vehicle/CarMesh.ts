import * as THREE from 'three';

/** Interface every drivable vehicle mesh implements (currently the scooter in ScooterMesh.ts). */
export interface CarMeshHandle {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  wheelMeshes: THREE.Group[];
  frontWheelSteerPivots: THREE.Group[];
  setPaintColor: (hex: string) => void;
  setLights: (
    headlightsOn: boolean,
    braking: boolean,
    reversing: boolean,
    nightFactor: number,
    hazardOn?: boolean
  ) => void;
  setFirstPersonMode: (enabled: boolean) => void;
  setRiderVisible?: (visible: boolean) => void;
  /** 0 = sitting up, 1 = fully ducked behind the screen (boost). */
  setRiderPose?: (duck: number) => void;
  updateMotion: (spinDelta: number, steerAngle: number, speedKmh: number, rpm: number) => void;
  dispose: () => void;
}
