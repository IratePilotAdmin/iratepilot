import Image from "next/image";

export function RatehawkPhotos({ images, name }: { images: string[]; name: string }) {
  if (images.length === 0) return null;
  return <div className="grid gap-3 sm:grid-cols-3">
    {images.slice(0, 3).map((image, index) => <Image key={image}
      src={image} alt={name + ", photo " + (index + 1)} width={640} height={480}
      unoptimized className="aspect-4/3 w-full object-cover" />)}
  </div>;
}
