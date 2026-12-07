// Two-part verification fixture: a plate with one through-bore.
// Rendered once to base.stl; the CLI does not compile this file.
$fn = 64;

plate_mm = 30;
thickness_mm = 8;
bore_mm = 8.4;

difference() {
  cube([plate_mm, plate_mm, thickness_mm], center = true);
  cylinder(h = thickness_mm + 2, d = bore_mm, center = true);
}
