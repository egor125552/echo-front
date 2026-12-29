import * as input from "../plugins/input.js";
import * as keyboardCameraTurn from "../plugins/keyboard-camera-turn.js";
import * as network from "../plugins/network.js";
import * as parachuteInput from "../plugins/parachute-input.js";
import * as parkourInput from "../plugins/parkour-input.js";
import * as gamepadInput from "../plugins/gamepad-input.js";
import * as iphoneGestures from "../plugins/iphone-gestures.js";
import * as touchControlSettings from "../plugins/touch-control-settings.js";
import * as controlProfile from "../plugins/control-profile.js";
import * as journal from "../plugins/play-journal.js";
import * as smoothing from "../plugins/snapshot-smoothing.js";
import * as hapticFeedback from "../plugins/haptic-feedback.js";
import * as gamepadHaptics from "../plugins/gamepad-haptics.js";
import * as speechSettings from "../plugins/speech-settings.js";
import * as socialProfile from "../plugins/social-profile.js";
import * as enemyAiSettings from "../plugins/enemy-ai-settings.js";
import * as accessibleMenus from "../plugins/accessible-menus.js";
import * as speechDiagnostics from "../plugins/speech-diagnostics.js";
import * as spatialAudio from "../plugins/spatial-audio.js";
import * as architecturalOcclusion from "../plugins/architectural-occlusion.js";
import * as destructionAudio from "../plugins/building-destruction-audio.js";
import * as crateInteraction from "../plugins/battle-royale-crate-interaction.js";
import * as audioResilience from "../plugins/audio-resilience.js";
import * as navigation from "../plugins/battle-royale-navigation.js";
import * as mapMenuActivation from "../plugins/map-menu-activation.js";
import * as navigationStatus from "../plugins/battle-royale-navigation-status.js";
import * as navigationFace from "../plugins/battle-royale-navigation-face.js";
import * as parachuteAudioPreload from "../plugins/parachute-audio-preload.js";
import * as soundPack from "../plugins/core-sound-pack.js";
import * as eventSoundPack from "../plugins/event-sound-pack.js";
import * as armorPlatingAudio from "../plugins/armor-plating-audio.js";
import * as environmentAudio from "../plugins/environment-audio.js";
import * as buildingAcoustics from "../plugins/building-acoustics.js";
import * as battleRoyaleAudio from "../plugins/battle-royale-audio.js";
import * as battleRoyaleZoneAudio from "../plugins/battle-royale-zone-audio.js";
import * as botParachuteAudio from "../plugins/battle-royale-bot-parachute-audio.js";
import * as vehicleAudio from "../plugins/battle-royale-vehicle-audio.js";
import * as ragdollAudio from "../plugins/battle-royale-ragdoll-audio.js";
import * as parachuteAudio from "../plugins/parachute-audio.js";
import * as parachuteDynamicsAudio from "../plugins/parachute-dynamics-audio.js";
import * as lowHealthAudio from "../plugins/low-health-audio.js";
import * as injuryFeedback from "../plugins/injury-feedback.js";
import * as hud from "../plugins/game-hud.js";
import * as announcer from "../plugins/announcer.js";
import * as tutorialGuide from "../plugins/tutorial-guide.js";
import * as lootAnnouncer from "../plugins/battle-royale-loot-announcer.js";
import * as parachuteAnnouncer from "../plugins/parachute-announcer.js";
import * as vehicleAnnouncer from "../plugins/battle-royale-vehicle-announcer.js";
import * as matchMods from "../plugins/match-mods.js";
import * as remoteVehicle from "../plugins/remote-vehicle.js";

import * as visualTouch from "../plugins/world/touch.js";
import * as visualWorld from "../plugins/world/view.js";

export const echoFrontClientPreset = [
  input,
  keyboardCameraTurn,
  network,
  parachuteInput,
  parkourInput,
  gamepadInput,
  touchControlSettings,
  controlProfile,
  iphoneGestures,
  journal,
  smoothing,
  hapticFeedback,
  gamepadHaptics,
  speechSettings,
  socialProfile,
  enemyAiSettings,
  accessibleMenus,
  speechDiagnostics,
  spatialAudio,
  architecturalOcclusion,
  destructionAudio,
  crateInteraction,
  audioResilience,
  navigation,
  mapMenuActivation,
  navigationStatus,
  navigationFace,
  parachuteAudioPreload,
  soundPack,
  eventSoundPack,
  armorPlatingAudio,
  environmentAudio,
  buildingAcoustics,
  battleRoyaleAudio,
  battleRoyaleZoneAudio,
  botParachuteAudio,
  vehicleAudio,
  ragdollAudio,
  parachuteAudio,
  parachuteDynamicsAudio,
  lowHealthAudio,
  injuryFeedback,
  hud,
  announcer,
  tutorialGuide,
  lootAnnouncer,
  parachuteAnnouncer,
  vehicleAnnouncer,
  remoteVehicle,
  matchMods,
  visualWorld,
  visualTouch,
];
