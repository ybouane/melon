# Called from native code by name.
-keep class surf.melon.mobile.core.Native { *; }
# kotlinx.serialization keeps the serializers of @Serializable classes through its own rules.
