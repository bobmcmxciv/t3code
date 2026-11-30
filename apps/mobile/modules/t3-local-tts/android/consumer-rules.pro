-keep class com.k2fsa.sherpa.onnx.** { *; }
-keep class expo.modules.t3localtts.** { *; }
-keep class kotlin.jvm.functions.Function1 { public java.lang.Object invoke(java.lang.Object); }
-keepclassmembers class * implements kotlin.jvm.functions.Function1 {
    public java.lang.Integer invoke(float[]);
    public java.lang.Object invoke(java.lang.Object);
}
