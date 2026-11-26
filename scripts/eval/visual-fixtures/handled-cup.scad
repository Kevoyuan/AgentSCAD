variant = "reference";
$fn = 96;

module cup_body() {
    difference() {
        cylinder(h = 65, r = 30);
        if (variant != "solid-cavity")
            translate([0, 0, 3]) cylinder(h = 64, r = 27);
    }
}

module loop_handle() {
    translate([34, 0, 33])
        rotate([90, 0, 0])
            linear_extrude(height = 8, center = true)
                difference() {
                    scale([1, 1.55]) circle(r = 14);
                    scale([1, 1.55]) circle(r = 9);
                    translate([-22, -24]) square([14, 48]);
                }
}

union() {
    cup_body();
    if (variant != "missing-handle") loop_handle();
}
