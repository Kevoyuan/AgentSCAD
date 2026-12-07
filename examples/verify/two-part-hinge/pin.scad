// Two-part verification fixture: a 8.0 mm pin in an 8.4 mm bore.
// Rendered once to pin.stl; the CLI does not compile this file.
$fn = 64;

pin_mm = 8.0;
length_mm = 12;

cylinder(h = length_mm, d = pin_mm, center = true);
