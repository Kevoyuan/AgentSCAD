// Original two-part fixture for the product parameter rebuild regression.
shaft_diameter = 6; // [4:1:10]
body_height = 6; // [5:1:9]
diametral_clearance = 0.3;
target_bore = shaft_diameter + diametral_clearance;
locator_bore = 6.3;
agentscad_part = "all";
$fn = 96;

module hinge_body() {
    difference() {
        translate([-15, -9, 0]) cube([30, 18, body_height]);
        translate([-7, 0, -1]) cylinder(h=body_height + 2, d=target_bore);
        translate([7, 0, -1]) cylinder(h=body_height + 2, d=locator_bore);
    }
}

module hinge_pin() {
    cylinder(h=6, d=shaft_diameter);
}

if (agentscad_part == "all" || agentscad_part == "holder") hinge_body();
if (agentscad_part == "all") translate([28, 0, 0]) hinge_pin();
if (agentscad_part == "shaft") hinge_pin();
