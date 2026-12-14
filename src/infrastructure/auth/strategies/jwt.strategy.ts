import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { IUserRepository } from '../../../modules/config/domain/repositories/user.repository.interface';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
    constructor(
        @Inject('IUserRepository')
        private readonly userRepository: IUserRepository,
    ) {
        super({
            jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
            ignoreExpiration: false,
            secretOrKey: process.env.JWT_SECRET || 'dev_secret_key',
        });
    }

    async validate(payload: any) {
        const user = await this.userRepository.findById(payload.sub);
        if (!user || user.isActive === false) {
            throw new UnauthorizedException('Tu sesión fue invalidada porque el usuario está inactivo o fue eliminado.');
        }

        const sector = user.sector || null;
        const sectors: string[] = sector
            ? sector.split(/[,;|]/).map((s: string) => s.trim().toUpperCase()).filter(Boolean)
            : [];

        return {
            id: user.id,
            username: user.username,
            role: user.role,
            sector,
            sectors,
            allowedDepotIds: user.allowedDepotIds || [],
            defaultRoute: user.defaultRoute || null,
        };
    }
}
