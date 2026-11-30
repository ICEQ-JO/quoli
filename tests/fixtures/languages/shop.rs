struct Shop {}
impl Shop {
    fn run(&self) { self.save(); }
    fn save(&self) {}
}
fn helper() {}
fn main() { helper(); }
