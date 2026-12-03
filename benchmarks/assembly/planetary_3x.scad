// Original epicyclic gear fixture, millimetres.
// Fixed internal ring, sun input and three planets on one carrier.
// The radial tabs and central bores are measurement features. This fixture is a
// kinematic demonstrator: tooth contact, backlash, load, efficiency and physical
// manufacture are not claimed by the measurement module.
agentscad_part = "all";
agentscad_pose = false;
input_deg = 0;
planet2_reverse = false;

module_mm = 2;
sun_teeth = 12;
planet_teeth = 12;
ring_teeth = 36;
thickness = 6;
sun_pitch = module_mm * sun_teeth / 2;
planet_pitch = module_mm * planet_teeth / 2;
ring_pitch = module_mm * ring_teeth / 2;
carrier_radius = module_mm * (sun_teeth + planet_teeth) / 2;
addendum = module_mm;
dedendum = 1.25 * module_mm;
carrier_z = -thickness / 2 - 1;

sun_angle = input_deg;
carrier_angle = input_deg * sun_teeth / (sun_teeth + ring_teeth);
// Fixed ring, sun input, carrier output. Positive input gives a negative
// absolute planet rotation for this tooth set.
planet_angle = carrier_angle * (1 + sun_teeth / planet_teeth)
  - input_deg * sun_teeth / planet_teeth;

// Straight-sided full-depth tooth. The marker sits in a root gap so it cannot
// merge with a tooth in the radial profile measurement.
module external_gear(teeth, pitch_radius, bore_radius) {
  tip_r = pitch_radius + addendum;
  root_r = pitch_radius - dedendum;
  half_tooth = 0.22 * 180 / teeth;
  marker_angle = 180 / teeth;
  marker_inner_r = root_r - 0.5;
  marker_outer_r = tip_r + 4;
  marker_half = atan(1.5 / marker_outer_r);
  // Five points along the tip arc and five along the root arc per tooth, so
  // the measured radii are not the chord minima of a four-point polygon.
  points = [
    for (i = [0 : teeth - 1], k = [0 : 9])
      let (local = k < 5
            ? -half_tooth + 2 * half_tooth * k / 4
            : half_tooth + (360 / teeth - 2 * half_tooth) * (k - 5) / 4,
           a = i * 360 / teeth + local,
           r = k < 5 ? tip_r : root_r)
      [r * cos(a), r * sin(a)]
  ];
  difference() {
    union() {
      linear_extrude(height = thickness, center = true, convexity = 10)
        polygon(points = points);
      // A radial wedge, not a rectangular cube: the sides stay radial, so
      // they cannot create phantom tip-radius intervals at other angles.
      rotate([0, 0, marker_angle])
        linear_extrude(height = thickness, center = true, convexity = 10)
          polygon(points = concat(
            [[marker_inner_r * cos(-marker_half), marker_inner_r * sin(-marker_half)]],
            [for (j = [0 : 4]) let (a = -marker_half + 2 * marker_half * j / 4)
              [marker_outer_r * cos(a), marker_outer_r * sin(a)]],
            [[marker_inner_r * cos(marker_half), marker_inner_r * sin(marker_half)]]
          ));
    }
    cylinder(h = thickness + 2, r = bore_radius, center = true, $fn = 32);
  }
}

// Internal ring teeth point inward. The thin wedge between the two tip points
// is material; the wide outer land between teeth is the root gap.
module internal_ring(teeth, pitch_radius, outer_radius) {
  tip_r = pitch_radius - addendum;
  root_r = pitch_radius + dedendum;
  half_tooth = 0.22 * 180 / teeth;
  // Five points along the tip arc and five along the root arc per tooth, so
  // the measured radii are not the chord minima of a four-point polygon.
  points = [
    for (i = [0 : teeth - 1], k = [0 : 9])
      let (local = k < 5
            ? -half_tooth + 2 * half_tooth * k / 4
            : half_tooth + (360 / teeth - 2 * half_tooth) * (k - 5) / 4,
           a = i * 360 / teeth + local,
           r = k < 5 ? tip_r : root_r)
      [r * cos(a), r * sin(a)]
  ];
  difference() {
    cylinder(h = thickness, r = outer_radius, center = true, $fn = 128);
    linear_extrude(height = thickness + 2, center = true, convexity = 10)
      polygon(points = points);
  }
}

module sun_local() { external_gear(sun_teeth, sun_pitch, 3); }
module planet_local() { external_gear(planet_teeth, planet_pitch, 2); }
module ring_local() {
  union() {
    internal_ring(ring_teeth, ring_pitch, 45);
    translate([45, 0, 0]) cube([8, 4, thickness], center = true);
  }
}

module carrier_local() {
  difference() {
    union() {
      cylinder(h = thickness, r = 8, center = true, $fn = 64);
      for (i = [0 : 2]) rotate([0, 0, i * 120])
        translate([12, 0, 0]) cube([24, 6, thickness], center = true);
      // Carrier marker at 60°, between two arms.
      rotate([0, 0, 60]) translate([10, 0, 0])
        cube([5, 3, thickness], center = true);
    }
    cylinder(h = thickness + 2, r = 3, center = true, $fn = 32);
  }
}

module posed_planet(index) {
  a = carrier_angle + index * 120;
  spin = index == 2 && planet2_reverse ? -planet_angle : planet_angle;
  translate([carrier_radius * cos(a), carrier_radius * sin(a), 0]) rotate([0, 0, spin]) planet_local();
}

module generated_part() {
  if (agentscad_part == "sun_pose") {
    rotate([0, 0, sun_angle]) sun_local();
  } else if (agentscad_part == "planet0_pose") {
    posed_planet(0);
  } else if (agentscad_part == "planet1_pose") {
    posed_planet(1);
  } else if (agentscad_part == "planet2_pose") {
    posed_planet(2);
  } else if (agentscad_part == "carrier_pose") {
    translate([0, 0, carrier_z]) rotate([0, 0, carrier_angle]) carrier_local();
  } else if (agentscad_part == "ring" || agentscad_part == "ring_pose") {
    ring_local();
  } else if (agentscad_part == "sun") {
    sun_local();
  } else if (agentscad_part == "planet") {
    planet_local();
  } else if (agentscad_part == "carrier") {
    carrier_local();
  } else {
    ring_local();
    rotate([0, 0, sun_angle]) sun_local();
    for (i = [0 : 2]) posed_planet(i);
    translate([0, 0, carrier_z]) rotate([0, 0, carrier_angle]) carrier_local();
  }
}
generated_part();

/* AGENTSCAD_ASSEMBLY_V1
{
  "schemaVersion": 1,
  "units": "mm",
  "coordinateSystem": "right-handed",
  "parts": [
    {"id": "ring", "name": "Fixed ring", "selector": "ring", "source": "generated", "material": null},
    {"id": "sun", "name": "Sun gear", "selector": "sun", "source": "generated", "material": null},
    {"id": "planet", "name": "Planet gear", "selector": "planet", "source": "generated", "material": null},
    {"id": "carrier", "name": "Carrier", "selector": "carrier", "source": "generated", "material": null}
  ],
  "instances": [
    {"id": "ring", "partId": "ring", "subassemblyId": null, "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]},
    {"id": "sun", "partId": "sun", "subassemblyId": null, "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]},
    {"id": "carrier", "partId": "carrier", "subassemblyId": null, "transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -4, 0, 0, 0, 1]},
    {"id": "planet0", "partId": "planet", "subassemblyId": null, "transform": [1, 0, 0, 24, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]},
    {"id": "planet1", "partId": "planet", "subassemblyId": null, "transform": [1, 0, 0, -12, 0, 1, 0, 20.784609690826528, 0, 0, 1, 0, 0, 0, 0, 1]},
    {"id": "planet2", "partId": "planet", "subassemblyId": null, "transform": [1, 0, 0, -12, 0, 1, 0, -20.784609690826528, 0, 0, 1, 0, 0, 0, 0, 1]}
  ],
  "subassemblies": [],
  "connections": [
    {"id": "sun_input", "type": "revolute", "a": "ring", "b": "sun", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": {"min": -60, "max": 60, "unit": "deg"}, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "carrier_output", "type": "revolute", "a": "ring", "b": "carrier", "frameA": {"origin": [0, 0, -4], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "planet_bearing_0", "type": "revolute", "a": "carrier", "b": "planet0", "frameA": {"origin": [24, 0, 4], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "external_mesh_0", "type": "gear", "a": "sun", "b": "planet0", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "internal_mesh_0", "type": "gear", "a": "ring", "b": "planet0", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "planet_bearing_1", "type": "revolute", "a": "carrier", "b": "planet1", "frameA": {"origin": [-12, 20.784609690826528, 4], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "external_mesh_1", "type": "gear", "a": "sun", "b": "planet1", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "internal_mesh_1", "type": "gear", "a": "ring", "b": "planet1", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "planet_bearing_2", "type": "revolute", "a": "carrier", "b": "planet2", "frameA": {"origin": [-12, -20.784609690826528, 4], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "external_mesh_2", "type": "gear", "a": "sun", "b": "planet2", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []},
    {"id": "internal_mesh_2", "type": "gear", "a": "ring", "b": "planet2", "frameA": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "frameB": {"origin": [0, 0, 0], "direction": [0, 0, 1]}, "range": null, "pitchMm": null, "ratio": null, "allowedContact": []}
  ],
  "groundedInstanceId": "ring",
  "motions": [
    {"id": "sun_sweep", "inputConnectionId": "sun_input", "range": {"min": -60, "max": 60, "unit": "deg"}, "sourceInput": {"parameter": "input_deg", "poseSelectors": {"ring": "ring_pose", "sun": "sun_pose", "carrier": "carrier_pose", "planet0": "planet0_pose", "planet1": "planet1_pose", "planet2": "planet2_pose"}, "planetaryMarkerBands": {"ring": {"minRadiusMm": 46, "maxRadiusMm": 50}, "carrier": {"minRadiusMm": 9.5, "maxRadiusMm": 12.6}}}}
  ],
  "operations": [],
  "manufacturing": null,
  "assumptions": [
    "The carrier has three separately observed instances of the same planet design."
  ],
  "unknowns": [
    "Mesh sampling does not verify tooth contact, backlash, load or manufacture."
  ]
}
END_AGENTSCAD_ASSEMBLY */
