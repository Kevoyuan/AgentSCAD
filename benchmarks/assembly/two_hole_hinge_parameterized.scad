// Original two-hole hinge parameter fixture. Expected dimensions are frozen in
// the TypeScript regression and are never read back from this source.
pin_diameter = 6.0; // [4:0.1:10]
target_clearance = 0.30;
target_hole_diameter = pin_diameter + target_clearance;
locating_hole_diameter = 6.30;
hinge_length = 50;
hinge_width = 20;
hinge_thickness = 6; // [4:0.5:10]
hole_spacing = 30;
identity_decoy = false;
identity_decoy_offset = 4.9;
identity_decoy_diameter = 1.0;
agentscad_part = "all";

module fitting_hole(diameter, height) {
  translate([0, 0, -height / 2 - 0.1])
    cylinder(d = diameter, h = height + 0.2, $fn = 64);
}

module hinge_body() {
  difference() {
    cube([hinge_length, hinge_width, hinge_thickness], center = true);
    translate([-hole_spacing / 2, 0, 0])
      fitting_hole(target_hole_diameter, hinge_thickness);
    translate([hole_spacing / 2, 0, 0])
      fitting_hole(locating_hole_diameter, hinge_thickness);
    if (identity_decoy)
      translate([-hole_spacing / 2 + identity_decoy_offset, 0, 0])
        fitting_hole(identity_decoy_diameter, hinge_thickness);
  }
}

module hinge_pin() {
  cylinder(
    d = pin_diameter,
    h = hinge_thickness + 4,
    center = true,
    $fn = 64
  );
}

if (agentscad_part == "body") {
  hinge_body();
} else if (agentscad_part == "pin") {
  hinge_pin();
} else {
  color("steelblue") hinge_body();
  color("orange") translate([-hole_spacing / 2, 0, 0]) hinge_pin();
}
